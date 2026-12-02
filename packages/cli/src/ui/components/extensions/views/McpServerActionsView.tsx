/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 拡張機能管理ダイアログの Installed タブで、MCP サーバー行を Enter で
// 開いたときの「詳細 + 操作」ビュー。
// - 呼び出し元: tabs/InstalledTab.tsx（view === 'mcp-detail' のとき）。
// - 表示部品は `/mcp` ダイアログ（packages/cli/src/ui/components/mcp/steps/ 配下）の
//   ServerDetailStep / ToolListStep / ToolDetailStep / ResourceListStep / ResourceDetailStep /
//   AuthenticateStep を再利用し、`/mcp` と同じ挙動にそろえている。
// - 本ファイルの責務: 設定・ツール/プロンプト/リソースのレジストリ・OAuth トークン保存領域から
//   表示用情報（MCPServerDisplayInfo）を組み立てること、接続状態の変化をリアルタイムに反映すること、
//   再接続・有効/無効切替・認証情報クリアの各操作を実行すること。
// MCP（Model Context Protocol）は外部ツールサーバーを LLM に接続するためのプロトコル。
import { useState, useCallback, useEffect } from 'react';
import { Text } from 'ink';
import { theme } from '../../../semantic-colors.js';
import { t } from '../../../../i18n/index.js';
import {
  type Config,
  getMCPServerStatus,
  removeMCPServerStatus,
  addMCPStatusChangeListener,
  removeMCPStatusChangeListener,
  mcpServerRequiresOAuth,
  MCPServerStatus,
  DiscoveredMCPTool,
  MCPOAuthTokenStorage,
  createDebugLogger,
  matchesAnyServerPattern,
} from '@qwen-code/qwen-code-core';
import { loadSettings, SettingScope } from '../../../../config/settings.js';
import { getErrorMessage } from '../../../../utils/errors.js';
import { ServerDetailStep } from '../../mcp/steps/ServerDetailStep.js';
import { ToolListStep } from '../../mcp/steps/ToolListStep.js';
import { ToolDetailStep } from '../../mcp/steps/ToolDetailStep.js';
import { ResourceListStep } from '../../mcp/steps/ResourceListStep.js';
import { ResourceDetailStep } from '../../mcp/steps/ResourceDetailStep.js';
import { AuthenticateStep } from '../../mcp/steps/AuthenticateStep.js';
import { isToolValid, getToolInvalidReasons } from '../../mcp/utils.js';
import type {
  MCPServerDisplayInfo,
  MCPToolDisplayInfo,
  MCPResourceDisplayInfo,
} from '../../mcp/types.js';
import type { StatusMessage } from '../ExtensionsManagerDialog.js';

// 【補足】デバッグログ用のロガー（タグ EXT_MCP_DETAIL）。現在のデバッグログセッションのログファイルに書き込み、
// セッションが無ければ何もしない（core/src/utils/debugLogger.ts の createDebugLogger()）。
const debugLogger = createDebugLogger('EXT_MCP_DETAIL');

// 【補足】このビュー内の画面状態。detail=サーバー詳細、tools/tool-detail=ツール一覧/詳細、
// resources/resource-detail=リソース一覧/詳細、authenticate=OAuth 認証画面。

type SubView =
  | 'detail'
  | 'tools'
  | 'tool-detail'
  | 'resources'
  | 'resource-detail'
  | 'authenticate';

interface McpServerActionsViewProps {
  config: Config;
  /** Name of the installed MCP server to manage. （管理対象のインストール済み MCP サーバー名） */
  serverName: string;
  /** Whether this view should respond to keyboard input. （このビューがキーボード入力に反応すべきかどうか） */
  isActive: boolean;
  onStatus: (status: StatusMessage | null) => void;
  /** Ask the parent list to reload (state changed). （状態が変わったので親の一覧に再読み込みを依頼する） */
  onReload: () => void;
  /** Leave the detail and return to the list. （詳細を離れて一覧に戻る） */
  onExit: () => void;
}

/**
 * MCP server detail + actions inside the extensions manager, reusing the
 * `/mcp` dialog's ServerDetailStep / ToolListStep / AuthenticateStep so the
 * behaviour (live status, view tools, enable/disable, re-authenticate, clear
 * auth) stays identical to `/mcp`.
 *
 * 日本語
 * 拡張機能マネージャー内での MCP サーバーの詳細 + 操作ビュー。`/mcp` ダイアログの
 * ServerDetailStep / ToolListStep / AuthenticateStep を再利用することで、挙動（リアルタイムの状態表示、
 * ツール表示、有効/無効切替、再認証、認証情報のクリア）を `/mcp` と同一に保つ。
 */
export const McpServerActionsView = ({
  config,
  serverName,
  isActive,
  onStatus,
  onReload,
  onExit,
}: McpServerActionsViewProps) => {
  const [sub, setSub] = useState<SubView>('detail');
  const [server, setServer] = useState<MCPServerDisplayInfo | null>(null);
  const [selectedTool, setSelectedTool] = useState<MCPToolDisplayInfo | null>(
    null,
  );
  const [selectedResource, setSelectedResource] =
    useState<MCPResourceDisplayInfo | null>(null);
  const [loading, setLoading] = useState(true);

  // 【補足】表示用のサーバー情報を組み立てる非同期関数。手順:
  // 1. Config からサーバー設定を取得（無ければ null = 既に削除されたなど）
  // 2. ツール/プロンプト/リソースの各レジストリから、このサーバー由来のものを数える
  // 3. 設定の出どころ（extension / project / user）を判定する
  // 4. OAuth トークンの有無を確認し、「要（再）認証」フラグを計算する
  const buildServer =
    useCallback(async (): Promise<MCPServerDisplayInfo | null> => {
      const mcpServers = config.getMcpServers() || {};
      const serverConfig = mcpServers[serverName];
      if (!serverConfig) return null;

      const settings = loadSettings();
      const userSettings = settings.forScope(SettingScope.User).settings;
      const workspaceSettings = settings.forScope(
        SettingScope.Workspace,
      ).settings;

      const status = getMCPServerStatus(serverName);
      const toolRegistry = config.getToolRegistry();
      const serverTools = (toolRegistry?.getAllTools() || []).filter(
        // 【補足】`tool is DiscoveredMCPTool` は型ガード（type predicate）。filter の結果の型が DiscoveredMCPTool[] に絞り込まれる。
        (tool): tool is DiscoveredMCPTool =>
          tool instanceof DiscoveredMCPTool && tool.serverName === serverName,
      );
      const promptRegistry = config.getPromptRegistry();
      const serverPrompts = (promptRegistry?.getAllPrompts() || []).filter(
        (p) => 'serverName' in p && p.serverName === serverName,
      );
      const serverResources =
        config.getResourceRegistry()?.getResourcesByServer(serverName) || [];

      // 【補足】出どころの判定は「拡張機能由来 → ワークスペース設定 → ユーザー設定」の優先順。
      let source: 'user' | 'project' | 'extension' = 'user';
      if (serverConfig.extensionName) {
        source = 'extension';
      } else if (workspaceSettings.mcpServers?.[serverName]) {
        source = 'project';
      } else if (userSettings.mcpServers?.[serverName]) {
        source = 'user';
      }

      let hasOAuthTokens = false;
      try {
        const credentials = await new MCPOAuthTokenStorage().getCredentials(
          serverName,
        );
        hasOAuthTokens = credentials !== null;
      } catch (error) {
        // A broken credential store (e.g. missing libsecret, locked keychain)
        // leaves hasOAuthTokens false, which can mislabel an authenticated
        // server as needing auth — log it so that's diagnosable.
        // 日本語: 資格情報ストアが壊れている場合（例: libsecret が無い、キーチェーンがロックされている）は
        // hasOAuthTokens が false のままになり、認証済みのサーバーを「要認証」と誤表示し得る。
        // 原因を調査できるようログに残す。
        debugLogger.warn('OAuth token lookup failed for', serverName, error);
      }

      return {
        name: serverName,
        status,
        source,
        config: serverConfig,
        toolCount: serverTools.length,
        invalidToolCount: serverTools.filter((x) => !x.name || !x.description)
          .length,
        promptCount: serverPrompts.length,
        resourceCount: serverResources.length,
        isDisabled: config.isMcpServerDisabled(serverName),
        hasOAuthTokens,
        // Needs (re-)authentication: a 401 during connect, or OAuth declared
        // with no stored token. Only meaningful while not connected.
        // 日本語: （再）認証が必要な状態: 接続時に 401 を受けた、または OAuth が宣言されているのに
        // 保存済みトークンが無い。未接続のときにだけ意味を持つ。
        // 【補足】mcpServerRequiresOAuth はコア側が接続時に 401 を検知して記録するサーバー名 → フラグの Map。
        requiresAuth:
          status !== MCPServerStatus.CONNECTED &&
          (mcpServerRequiresOAuth.get(serverName) === true ||
            (Boolean(serverConfig.oauth?.enabled) && !hasOAuthTokens)),
      };
    }, [config, serverName]);

  // Re-stamp status (and the status-derived needs-auth flag) synchronously
  // right before setState: a status change landing during buildServer's
  // awaits would fire the listener against the old state and then be
  // overwritten by the stale snapshot.
  // 日本語: setState の直前に、状態（とそこから導かれる要認証フラグ）を同期的に打ち直す。
  // buildServer の await 中に状態変化が届くと、リスナーは古い state に対して動いた後、
  // 古いスナップショットで上書きされてしまうためである。
  const freshen = useCallback(
    (info: MCPServerDisplayInfo | null): MCPServerDisplayInfo | null => {
      if (!info) return info;
      const status = getMCPServerStatus(info.name);
      return {
        ...info,
        status,
        requiresAuth:
          status === MCPServerStatus.CONNECTED
            ? false
            : mcpServerRequiresOAuth.get(info.name) === true ||
              info.requiresAuth,
      };
    },
    [],
  );

  // 【補足】サーバー情報を再構築して表示を更新し、親の一覧にも再読み込みを依頼する。各操作の後に呼ぶ。
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setServer(freshen(await buildServer()));
    } catch (error) {
      debugLogger.error('Failed to load MCP server:', error);
    } finally {
      setLoading(false);
    }
    onReload();
  }, [buildServer, freshen, onReload]);

  // 【補足】初回マウント時の読み込み。cancelled フラグは、非同期処理の完了前にアンマウントされた場合に
  // setState しないための定番パターン（クリーンアップ関数で true にする）。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const info = await buildServer();
      if (!cancelled) {
        setServer(freshen(info));
        setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [buildServer, freshen]);

  // Live-update the connection status shown in the detail view.
  // 日本語: 詳細ビューに表示している接続状態をリアルタイムに更新する。
  // 【補足】コアの MCP 状態変化リスナーに登録し、アンマウント時（クリーンアップ）に解除する。
  useEffect(() => {
    const listener = (name: string, status?: MCPServerStatus) => {
      if (name !== serverName || status === undefined) return;
      setServer((prev) =>
        prev
          ? {
              ...prev,
              status,
              // Keep needs-auth in step with the live status (the 401 marker
              // is written before the DISCONNECTED event fires).
              // 日本語: 要認証フラグをリアルタイムの状態と同期させる（401 の目印は
              // DISCONNECTED イベントが発火する前に書き込まれる）。
              requiresAuth:
                status === MCPServerStatus.CONNECTED
                  ? false
                  : mcpServerRequiresOAuth.get(name) === true ||
                    prev.requiresAuth,
            }
          : prev,
      );
    };
    addMCPStatusChangeListener(listener);
    return () => removeMCPStatusChangeListener(listener);
  }, [serverName]);

  // 【補足】ツール一覧サブビュー用に、このサーバー由来のツールを表示用の形に変換する。
  // 名前や説明が欠けたツールは isValid=false とし、理由（invalidReason）を添える。
  const getServerTools = useCallback((): MCPToolDisplayInfo[] => {
    const toolRegistry = config.getToolRegistry();
    if (!toolRegistry) return [];
    const out: MCPToolDisplayInfo[] = [];
    for (const tool of toolRegistry.getAllTools()) {
      if (
        !(tool instanceof DiscoveredMCPTool) ||
        tool.serverName !== serverName
      )
        continue;
      const valid = isToolValid(tool.name, tool.description);
      out.push({
        name: tool.name || t('(unnamed)'),
        description: tool.description,
        serverName: tool.serverName,
        schema: tool.parameterSchema as object | undefined,
        annotations: tool.annotations,
        isValid: valid,
        invalidReason: valid
          ? undefined
          : getToolInvalidReasons(tool.name, tool.description).join(', '),
      });
    }
    return out;
  }, [config, serverName]);

  // 【補足】リソース一覧サブビュー用に、このサーバーのリソースを表示用の形に変換する。
  const getServerResources = useCallback((): MCPResourceDisplayInfo[] => {
    const resourceRegistry = config.getResourceRegistry();
    if (!resourceRegistry) return [];
    return resourceRegistry
      .getResourcesByServer(serverName)
      .map((resource) => ({
        uri: resource.uri,
        name: resource.name,
        title: resource.title,
        description: resource.description,
        mimeType: resource.mimeType,
        size: resource.size,
        serverName: resource.serverName,
      }));
  }, [config, serverName]);

  // 【補足】再接続: ツールレジストリにこのサーバーのツールを再探索（接続し直し）させてから再読み込みする。
  const handleReconnect = useCallback(async () => {
    try {
      await config.getToolRegistry()?.discoverToolsForServer(serverName);
      await reload();
    } catch (error) {
      onStatus({ type: 'error', text: getErrorMessage(error) });
    }
  }, [config, serverName, reload, onStatus]);

  // 【補足】有効/無効の切替。サーバーの出どころによって無効化の方法を変える:
  // - 有効化: 拡張機能スコープの無効フラグ、User/Workspace 両方の mcp.excluded、実行時の除外リストから外し、再探索
  // - 拡張機能由来の無効化: 拡張機能スコープの設定だけを使い、グローバルの mcp.excluded は触らない
  // - user/project 由来の無効化: 該当スコープの settings の mcp.excluded に追加し、レジストリ側でも無効化
  const handleToggleDisable = useCallback(async () => {
    if (!server) return;
    const toolRegistry = config.getToolRegistry();
    try {
      if (server.isDisabled) {
        // Enable: clear the extension-scoped disable flag (if any), drop from
        // both exclusion lists + runtime, then rediscover.
        // 日本語: 有効化: 拡張機能スコープの無効フラグ（あれば）を解除し、両方の除外リストと
        // 実行時の除外から外してから、再探索する。
        const extensionName = server.config.extensionName;
        if (extensionName) {
          config
            .getExtensionManager()
            ?.setMcpServerDisabled(extensionName, serverName, false);
        }
        const settings = loadSettings();
        for (const scope of [SettingScope.User, SettingScope.Workspace]) {
          const excluded =
            settings.forScope(scope).settings.mcp?.excluded || [];
          if (excluded.includes(serverName)) {
            settings.setValue(
              scope,
              'mcp.excluded',
              excluded.filter((n: string) => n !== serverName),
            );
          }
        }
        const runtimeExcluded = config.getExcludedMcpServers() || [];
        config.setExcludedMcpServers(
          runtimeExcluded.filter((n) => n !== serverName),
        );
        await toolRegistry?.discoverToolsForServer(serverName);
      } else if (server.source === 'extension') {
        // Disable via the extension-scoped preference so the global
        // mcp.excluded list (and same-named servers elsewhere) are untouched.
        // 日本語: 拡張機能スコープの設定を使って無効化する。これによりグローバルの mcp.excluded リスト
        // （および別の場所にある同名サーバー）には影響を与えない。
        const extensionName = server.config.extensionName;
        const manager = config.getExtensionManager();
        if (!extensionName || !manager) {
          onStatus({
            type: 'info',
            text: t('Cannot disable an extension-provided MCP server here.'),
          });
          return;
        }
        manager.setMcpServerDisabled(extensionName, serverName, true);
        await toolRegistry?.disconnectServer(serverName);
        // Drop the status entry so the footer health pill doesn't keep
        // counting an intentionally disabled server as offline.
        // 日本語: 状態エントリを削除し、フッターのヘルス表示が、意図的に無効化したサーバーを
        // オフラインとして数え続けないようにする。
        removeMCPServerStatus(serverName);
      } else {
        const scope =
          server.source === 'project'
            ? SettingScope.Workspace
            : SettingScope.User;
        const settings = loadSettings();
        const excluded = settings.forScope(scope).settings.mcp?.excluded || [];
        // 【補足】既存の除外パターンに既にマッチしていれば重複追加しない。
        if (!matchesAnyServerPattern(serverName, excluded)) {
          settings.setValue(scope, 'mcp.excluded', [...excluded, serverName]);
        }
        await toolRegistry?.disableMcpServer(serverName);
      }
      await reload();
    } catch (error) {
      onStatus({ type: 'error', text: getErrorMessage(error) });
    }
  }, [server, config, serverName, reload, onStatus]);

  // 【補足】認証情報のクリア: 保存済み OAuth トークンを削除し、接続を切ってから再読み込みする。
  const handleClearAuth = useCallback(async () => {
    try {
      await new MCPOAuthTokenStorage().deleteCredentials(serverName);
      await config.getToolRegistry()?.disconnectServer(serverName);
      await reload();
      onStatus({
        type: 'success',
        text: t('Cleared authentication for "{{name}}".', { name: serverName }),
      });
    } catch (error) {
      onStatus({ type: 'error', text: getErrorMessage(error) });
    }
  }, [config, serverName, reload, onStatus]);

  // 【補足】以下はサブビューごとの描画切替。初回読み込み中（まだ server が無い）だけ「Loading...」を出す。
  if (loading && !server) {
    return <Text color={theme.text.secondary}>{t('Loading...')}</Text>;
  }

  // 【補足】認証画面から戻ったときは、トークン状態が変わっている可能性があるので再読み込みする。
  if (sub === 'authenticate') {
    return (
      <AuthenticateStep
        server={server}
        isActive={isActive}
        onBack={() => {
          setSub('detail');
          void reload();
        }}
      />
    );
  }

  if (sub === 'tool-detail') {
    return (
      <ToolDetailStep
        tool={selectedTool}
        isActive={isActive}
        onBack={() => setSub('tools')}
      />
    );
  }

  if (sub === 'tools') {
    return (
      <ToolListStep
        tools={getServerTools()}
        serverName={serverName}
        isActive={isActive}
        onSelect={(tool) => {
          setSelectedTool(tool);
          setSub('tool-detail');
        }}
        onBack={() => setSub('detail')}
      />
    );
  }

  if (sub === 'resource-detail') {
    return (
      <ResourceDetailStep
        resource={selectedResource}
        isActive={isActive}
        onBack={() => setSub('resources')}
      />
    );
  }

  if (sub === 'resources') {
    return (
      <ResourceListStep
        resources={getServerResources()}
        serverName={serverName}
        isActive={isActive}
        onSelect={(resource) => {
          setSelectedResource(resource);
          setSub('resource-detail');
        }}
        onBack={() => setSub('detail')}
      />
    );
  }

  return (
    <ServerDetailStep
      server={server}
      isActive={isActive}
      onViewTools={() => setSub('tools')}
      onViewResources={() => setSub('resources')}
      onReconnect={() => void handleReconnect()}
      onDisable={() => void handleToggleDisable()}
      onAuthenticate={() => setSub('authenticate')}
      onClearAuth={() => void handleClearAuth()}
      onBack={onExit}
    />
  );
};
