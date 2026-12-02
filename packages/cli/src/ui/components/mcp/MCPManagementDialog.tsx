/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/mcp` コマンドで開く MCP（Model Context Protocol）サーバー管理ダイアログの
// 本体。components/DialogManager.tsx から <MCPManagementDialog onClose={uiActions.closeMcpDialog} /> として描画される。
// 主な責務:
// 1. core の Config・ツール/プロンプト/リソースレジストリ・接続状態・OAuth トークン保存・承認状態から
//    各サーバーの表示用情報（MCPServerDisplayInfo）を組み立てる（fetchServerData）
// 2. 接続状態の変化をリスナーで購読し、一覧/詳細の表示をリアルタイム更新する
// 3. 画面遷移をナビゲーションスタック（配列）で管理し、steps/*.tsx の各ステップを切り替えて描画する
// 4. 再接続・承認・有効化/無効化・OAuth 認証情報の消去といった操作を core / 設定ファイルに反映する
// 画面構成は「ヘッダー（renderStepHeader）+ 本文（renderStepContent）+ フッターの操作ヒント（renderStepFooter）」。
// 【補足】OpenTUI 版の同等実装が ui/opentui/dialog-data.ts と dialogs-mcp.tsx にあり、こちらと挙動を揃えている。

import { useState, useCallback, useEffect, useMemo } from 'react';
import { Box, Text } from 'ink';
import { theme } from '../../semantic-colors.js';
import { useKeypress } from '../../hooks/useKeypress.js';
import { t } from '../../../i18n/index.js';
import type {
  MCPManagementDialogProps,
  MCPServerDisplayInfo,
  MCPToolDisplayInfo,
  MCPResourceDisplayInfo,
} from './types.js';
import { MCP_MANAGEMENT_STEPS } from './types.js';
import { ServerListStep } from './steps/ServerListStep.js';
import { ServerDetailStep } from './steps/ServerDetailStep.js';
import { ToolListStep } from './steps/ToolListStep.js';
import { ToolDetailStep } from './steps/ToolDetailStep.js';
import { ResourceListStep } from './steps/ResourceListStep.js';
import { ResourceDetailStep } from './steps/ResourceDetailStep.js';
import { DisableScopeSelectStep } from './steps/DisableScopeSelectStep.js';
import { AuthenticateStep } from './steps/AuthenticateStep.js';
import { useConfig } from '../../contexts/ConfigContext.js';
import {
  isGatedMcpScope,
  matchesAnyServerPattern,
} from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import type { MCPServerConfig } from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import { MCPOAuthTokenStorage } from '@qwen-code/qwen-code-core/mcp/oauth-token-storage.js';
import { mcpServerRequiresOAuth } from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import type { DiscoveredMCPPrompt } from '@qwen-code/qwen-code-core/tools/mcp-client.js';
import {
  getMCPServerStatus,
  removeMCPServerStatus,
  addMCPStatusChangeListener,
  removeMCPStatusChangeListener,
  MCPServerStatus,
} from '@qwen-code/qwen-code-core/tools/mcp-status.js';
import { DiscoveredMCPTool } from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import type { AnyDeclarativeTool } from '@qwen-code/qwen-code-core/tools/tools.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { loadSettings, SettingScope } from '../../../config/settings.js';
import { loadMcpApprovals } from '../../../config/mcpApprovals.js';
import { isToolValid, getToolInvalidReasons } from './utils.js';

// 【補足】デバッグログ出力用のロガー（'MCP_DIALOG' というタグ付きで出力される）。
const debugLogger = createDebugLogger('MCP_DIALOG');

export const MCPManagementDialog: React.FC<MCPManagementDialogProps> = ({
  onClose,
}) => {
  // 【補足】React Context から core の Config（設定・レジストリ等への入口）を取得する。
  const config = useConfig();

  // 【補足】画面の状態:
  // - servers: 表示用のサーバー情報一覧
  // - selectedServerIndex: 選択中サーバーの servers 内インデックス（-1 は未選択）
  // - selectedTool / selectedResource: 詳細画面で表示するツール/リソース
  // - navigationStack: 画面遷移の履歴。末尾が現在のステップで、「戻る」は末尾を取り除く（ブラウザ履歴のようなスタック）
  // - isLoading: 読み込み・操作中フラグ（true の間は本文に「Loading...」を表示）
  const [servers, setServers] = useState<MCPServerDisplayInfo[]>([]);
  const [selectedServerIndex, setSelectedServerIndex] = useState<number>(-1);
  const [selectedTool, setSelectedTool] = useState<MCPToolDisplayInfo | null>(
    null,
  );
  const [selectedResource, setSelectedResource] =
    useState<MCPResourceDisplayInfo | null>(null);
  const [navigationStack, setNavigationStack] = useState<string[]>([
    MCP_MANAGEMENT_STEPS.SERVER_LIST,
  ]);
  const [isLoading, setIsLoading] = useState(true);

  // Load MCP server data - extracted to a separate function for reuse
  // MCP サーバーのデータを読み込む。再利用のため独立した関数に切り出している。
  // 【補足】初回表示（下の useEffect）と、各操作後の再読み込み（reloadServers）の両方から呼ばれる。
  // useCallback は依存配列（[config]）が変わらない限り同じ関数インスタンスを返すメモ化フック。
  const fetchServerData = useCallback(async (): Promise<
    MCPServerDisplayInfo[]
  > => {
    if (!config) return [];

    const mcpServers = config.getMcpServers() || {};
    const toolRegistry = config.getToolRegistry();
    const promptRegistry = config.getPromptRegistry();
    const resourceRegistry = config.getResourceRegistry();

    // Approval state is keyed by the same project root the approval dialog
    // writes under — `getWorkingDir()` (see useMcpApproval) — so the lookup
    // matches what discovery gated on.
    //
    // 日本語
    // 承認状態は、承認ダイアログが書き込むときと同じプロジェクトルート
    // （`getWorkingDir()`。useMcpApproval を参照）をキーにしている。そうすることで、
    // ここでの参照結果がディスカバリー時のゲート判定と一致する。
    const approvals = loadMcpApprovals();
    const approvalRoot = config.getWorkingDir();

    const serverInfos: MCPServerDisplayInfo[] = [];

    // 【補足】設定済みの全サーバー（name → 設定）を順に処理する。Object.entries はオブジェクトを
    // [キー, 値] の配列に変換する（Java の Map.entrySet() に近い）。ループ内に await があるため逐次処理になる。
    for (const [name, serverConfig] of Object.entries(mcpServers) as Array<
      [string, MCPServerConfig]
    >) {
      const status = getMCPServerStatus(name);

      // Get tools for this server
      // このサーバーのツールを取得する。
      // 【補足】`(t): t is DiscoveredMCPTool` は型ガード（type predicate）。filter の結果の型が
      // DiscoveredMCPTool[] に絞り込まれる。instanceof で MCP 由来のツールだけを選んでいる。
      const allTools: AnyDeclarativeTool[] = toolRegistry?.getAllTools() || [];
      const serverTools = allTools.filter(
        (t): t is DiscoveredMCPTool =>
          t instanceof DiscoveredMCPTool && t.serverName === name,
      );

      // Get prompts for this server
      // このサーバーのプロンプトを取得する。
      const allPrompts: DiscoveredMCPPrompt[] =
        promptRegistry?.getAllPrompts() || [];
      const serverPrompts = allPrompts.filter(
        (p) => 'serverName' in p && p.serverName === name,
      );

      // Get resources for this server
      // このサーバーのリソースを取得する。
      const serverResources =
        resourceRegistry?.getResourcesByServer(name) || [];

      // Determine source type
      // 出所の種類を判定する。
      // 【補足】拡張機能（extension）由来が最優先で、次に設定の scope（project/workspace/system）を見る。
      // どれにも当たらなければ user（ユーザー設定）とみなす。
      let source: MCPServerDisplayInfo['source'] = 'user';
      if (serverConfig.extensionName) {
        source = 'extension';
      } else if (serverConfig.scope === 'project') {
        source = 'project';
      } else if (serverConfig.scope === 'workspace') {
        source = 'workspace';
      } else if (serverConfig.scope === 'system') {
        source = 'system';
      }

      // Use config.isMcpServerDisabled() to check if server is disabled
      // サーバーが無効化されているかは config.isMcpServerDisabled() で判定する。
      const isDisabled = config.isMcpServerDisabled(name);

      // Count invalid tools (missing name or description)
      // 無効なツール（name または description が欠けているもの）を数える。
      const invalidToolCount = serverTools.filter(
        (t) => !t.name || !t.description,
      ).length;

      // Check if OAuth tokens exist for this server
      // このサーバーの OAuth トークンが保存されているかを確認する。
      let hasOAuthTokens = false;
      try {
        const tokenStorage = new MCPOAuthTokenStorage();
        const credentials = await tokenStorage.getCredentials(name);
        hasOAuthTokens = credentials !== null;
      } catch {
        // Ignore errors when checking token existence
        // トークンの存在確認で起きたエラーは無視する（その場合は「トークン無し」扱い）。
      }

      // Needs (re-)authentication: a 401 during connect, or OAuth declared
      // with no stored token. Only meaningful while not connected.
      //
      // 日本語
      // （再）認証が必要か: 接続時に 401 を受けた、または OAuth を宣言しているのに保存済み
      // トークンが無い場合。未接続のときにだけ意味を持つ。
      // 【補足】mcpServerRequiresOAuth は core の mcp-client.ts が保持する「401 を返したサーバー」の Map。
      const requiresAuth =
        status !== MCPServerStatus.CONNECTED &&
        (mcpServerRequiresOAuth.get(name) === true ||
          (Boolean(serverConfig.oauth?.enabled) && !hasOAuthTokens));

      // Why a gated (#4615) server is skipped by discovery: `pending` (awaiting
      // a first/renewed approval) or `rejected`. Only gated scopes carry this;
      // `approved` (and all non-gated scopes) leave it undefined.
      //
      // 日本語
      // 承認ゲート対象（#4615）のサーバーがディスカバリーでスキップされる理由: `pending`
      // （初回／再承認待ち）または `rejected`（拒否済み）。値を持つのはゲート対象スコープだけで、
      // `approved`（およびゲート対象外のスコープ）では undefined のままにする。
      let approvalState: 'pending' | 'rejected' | undefined;
      if (isGatedMcpScope(serverConfig.scope)) {
        const state = approvals.getState(approvalRoot, name, serverConfig);
        if (state !== 'approved') {
          approvalState = state;
        }
      }

      serverInfos.push({
        name,
        status,
        source,
        config: serverConfig,
        toolCount: serverTools.length,
        invalidToolCount,
        promptCount: serverPrompts.length,
        resourceCount: serverResources.length,
        isDisabled,
        hasOAuthTokens,
        requiresAuth,
        approvalState,
      });
    }

    return serverInfos;
  }, [config]);

  // Synchronously refresh status + needs-auth on a fetched snapshot.
  // 取得済みスナップショットの接続状態と要認証フラグを同期的に最新化する。
  // 【補足】`{ ...s, status }` はスプレッド構文で、s をコピーしつつ一部のプロパティだけ上書きした新オブジェクトを作る。
  // React の状態は不変（immutable）に扱うのが原則のため、元オブジェクトを直接書き換えない。
  const restampStatus = useCallback((s: MCPServerDisplayInfo) => {
    const status = getMCPServerStatus(s.name);
    return {
      ...s,
      status,
      requiresAuth:
        status === MCPServerStatus.CONNECTED
          ? false
          : mcpServerRequiresOAuth.get(s.name) === true || s.requiresAuth,
    };
  }, []);

  // Load MCP server data on initial render
  // 初回レンダリング時に MCP サーバーのデータを読み込む。
  // 【補足】useEffect の中で async 関数を定義して呼ぶのは定番パターン（useEffect のコールバック自体は
  // Promise を返せないため）。
  useEffect(() => {
    const loadServers = async () => {
      setIsLoading(true);
      try {
        const serverInfos = await fetchServerData();
        // Re-stamp statuses (and the status-derived needs-auth flag)
        // synchronously right before setState: a status change landing
        // during fetch's awaits would fire the listener against the OLD
        // state and then be overwritten by this snapshot.
        //
        // 日本語
        // setState の直前に、接続状態（とそこから導かれる要認証フラグ）を同期的に打ち直す。
        // fetch の await 中に状態変化が起きると、リスナーは古い状態に対して発火し、
        // その結果がこのスナップショットで上書きされてしまうため。
        setServers(serverInfos.map(restampStatus));
      } catch (error) {
        debugLogger.error('Error loading MCP servers:', error);
      } finally {
        setIsLoading(false);
      }
    };

    loadServers();
  }, [fetchServerData, restampStatus]);

  // Live-update server rows (and the derived detail view) when a connection
  // status changes, e.g. a "connecting" server finishing.
  //
  // 日本語
  // 接続状態が変化したとき（例: 「connecting」だったサーバーの接続完了）に、サーバー行
  // （とそこから導かれる詳細画面）をリアルタイムに更新する。
  // 【補足】useEffect の戻り値はクリーンアップ関数で、ダイアログが閉じる（アンマウントされる）ときに
  // リスナー登録を解除する。依存配列が [] なのでマウント時に 1 回だけ登録される。
  useEffect(() => {
    const listener = (serverName: string, status?: MCPServerStatus) => {
      if (status === undefined) return; // removals are handled by reloads （削除は再読み込みで反映するのでここでは無視）
      setServers((prev) =>
        prev.map((s) =>
          s.name === serverName
            ? {
                ...s,
                status,
                // Keep needs-auth in step with the live status: a connect
                // proves auth works; a failure may have just set the 401
                // marker (it is written before the DISCONNECTED event).
                //
                // 日本語
                // 要認証フラグをリアルタイムの接続状態と連動させる: 接続できたなら認証は機能している。
                // 失敗時は 401 マーカーが設定された直後かもしれない（マーカーは DISCONNECTED イベントより
                // 先に書き込まれる）。
                requiresAuth:
                  status === MCPServerStatus.CONNECTED
                    ? false
                    : mcpServerRequiresOAuth.get(serverName) === true ||
                      s.requiresAuth,
              }
            : s,
        ),
      );
    };
    addMCPStatusChangeListener(listener);
    return () => removeMCPStatusChangeListener(listener);
  }, []);

  // Selected server
  // 選択中のサーバー（範囲外のインデックスなら null）。
  // 【補足】インデックスで保持しているので、servers が再読み込みで更新されると最新の情報が自動的に反映される。
  const selectedServer = useMemo(() => {
    if (selectedServerIndex >= 0 && selectedServerIndex < servers.length) {
      return servers[selectedServerIndex];
    }
    return null;
  }, [servers, selectedServerIndex]);

  // Current step
  // 現在のステップ（ナビゲーションスタックの末尾。空ならサーバー一覧）。
  const getCurrentStep = useCallback(
    () =>
      navigationStack[navigationStack.length - 1] ||
      MCP_MANAGEMENT_STEPS.SERVER_LIST,
    [navigationStack],
  );

  // Navigation handlers
  // 画面遷移のハンドラー。進むときはスタックに積み、戻るときは末尾を取り除く（最初の画面より前には戻らない）。
  const handleNavigateToStep = useCallback((step: string) => {
    setNavigationStack((prev) => [...prev, step]);
  }, []);

  const handleNavigateBack = useCallback(() => {
    setNavigationStack((prev) => {
      if (prev.length <= 1) return prev;
      return prev.slice(0, -1);
    });
  }, []);

  // Select server
  // サーバーを選択して詳細画面へ進む。
  const handleSelectServer = useCallback(
    (index: number) => {
      setSelectedServerIndex(index);
      handleNavigateToStep(MCP_MANAGEMENT_STEPS.SERVER_DETAIL);
    },
    [handleNavigateToStep],
  );

  // Get server tool list
  // 選択中サーバーのツール一覧を（表示用の形に変換して）取得する。
  const getServerTools = useCallback((): MCPToolDisplayInfo[] => {
    if (!config || !selectedServer) return [];

    const toolRegistry = config.getToolRegistry();
    if (!toolRegistry) return [];

    const allTools: AnyDeclarativeTool[] = toolRegistry.getAllTools();
    const mcpTools: DiscoveredMCPTool[] = [];
    for (const tool of allTools) {
      if (
        tool instanceof DiscoveredMCPTool &&
        tool.serverName === selectedServer.name
      ) {
        mcpTools.push(tool);
      }
    }
    return mcpTools.map((tool) => {
      // Check if tool is valid (has both name and description required by LLM)
      // ツールが有効か（LLM が必要とする name と description の両方を持つか）を確認する。
      const isValid = isToolValid(tool.name, tool.description);

      let invalidReason: string | undefined;
      if (!isValid) {
        const reasons = getToolInvalidReasons(tool.name, tool.description);
        invalidReason = reasons.join(', ');
      }

      return {
        name: tool.name || t('(unnamed)'),
        description: tool.description,
        serverName: tool.serverName,
        schema: tool.parameterSchema as object | undefined,
        annotations: tool.annotations,
        isValid,
        invalidReason,
      };
    });
  }, [config, selectedServer]);

  // Get server resource list
  // 選択中サーバーのリソース一覧を取得する。
  const getServerResources = useCallback((): MCPResourceDisplayInfo[] => {
    if (!config || !selectedServer) return [];

    const resourceRegistry = config.getResourceRegistry();
    if (!resourceRegistry) return [];

    return resourceRegistry
      .getResourcesByServer(selectedServer.name)
      .map((resource) => ({
        uri: resource.uri,
        name: resource.name,
        title: resource.title,
        description: resource.description,
        mimeType: resource.mimeType,
        size: resource.size,
        serverName: resource.serverName,
      }));
  }, [config, selectedServer]);

  // View tool list
  // ツール一覧画面へ進む。
  const handleViewTools = useCallback(() => {
    handleNavigateToStep(MCP_MANAGEMENT_STEPS.TOOL_LIST);
  }, [handleNavigateToStep]);

  // View resource list
  // リソース一覧画面へ進む。
  const handleViewResources = useCallback(() => {
    handleNavigateToStep(MCP_MANAGEMENT_STEPS.RESOURCE_LIST);
  }, [handleNavigateToStep]);

  // Authenticate
  // OAuth 認証画面へ進む。
  const handleAuthenticate = useCallback(() => {
    handleNavigateToStep(MCP_MANAGEMENT_STEPS.AUTHENTICATE);
  }, [handleNavigateToStep]);

  // Select tool
  // ツールを選択して詳細画面へ進む。
  const handleSelectTool = useCallback(
    (tool: MCPToolDisplayInfo) => {
      setSelectedTool(tool);
      handleNavigateToStep(MCP_MANAGEMENT_STEPS.TOOL_DETAIL);
    },
    [handleNavigateToStep],
  );

  // Select resource
  // リソースを選択して詳細画面へ進む。
  const handleSelectResource = useCallback(
    (resource: MCPResourceDisplayInfo) => {
      setSelectedResource(resource);
      handleNavigateToStep(MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL);
    },
    [handleNavigateToStep],
  );

  // Reload server data - uses the extracted fetchServerData function
  // サーバーデータを再読み込みする。切り出した fetchServerData 関数を利用する。
  const reloadServers = useCallback(async () => {
    setIsLoading(true);
    try {
      const serverInfos = await fetchServerData();
      // Same synchronous re-stamp as the initial load (see comment there).
      // 初回読み込みと同じ同期的な打ち直しを行う（理由はそちらのコメントを参照）。
      setServers(serverInfos.map(restampStatus));
    } catch (error) {
      debugLogger.error('Error reloading MCP servers:', error);
    } finally {
      setIsLoading(false);
    }
  }, [fetchServerData, restampStatus]);

  // Clear OAuth authentication tokens and disconnect the server
  // OAuth 認証トークンを消去し、サーバーとの接続を切る。
  // 【補足】手順: 1) トークン保存先から削除 → 2) ツールレジストリ経由で切断 → 3) 一覧を再読み込み。
  const handleClearAuth = useCallback(async () => {
    if (!config || !selectedServer) return;

    try {
      setIsLoading(true);
      const tokenStorage = new MCPOAuthTokenStorage();
      await tokenStorage.deleteCredentials(selectedServer.name);
      debugLogger.info(
        `Cleared OAuth tokens for server '${selectedServer.name}'`,
      );

      // Disconnect the server so it no longer appears as connected
      // 接続済みと表示され続けないよう、サーバーを切断する。
      const toolRegistry = config.getToolRegistry();
      if (toolRegistry) {
        await toolRegistry.disconnectServer(selectedServer.name);
      }

      // Reload to update hasOAuthTokens flag and server status
      // hasOAuthTokens フラグと接続状態を更新するため再読み込みする。
      await reloadServers();
    } catch (error) {
      debugLogger.error(
        `Error clearing OAuth tokens for server '${selectedServer.name}':`,
        error,
      );
    } finally {
      setIsLoading(false);
    }
  }, [config, selectedServer, reloadServers]);

  // Reconnect server
  // サーバーに再接続する。
  // 【補足】discoverToolsForServer() は接続し直してツール等を再取得（ディスカバリー）する core の処理。
  const handleReconnect = useCallback(async () => {
    if (!config || !selectedServer) return;

    try {
      setIsLoading(true);
      const toolRegistry = config.getToolRegistry();
      if (toolRegistry) {
        await toolRegistry.discoverToolsForServer(selectedServer.name);
      }
      // Reload server data to update status
      // 接続状態を更新するためサーバーデータを再読み込みする。
      await reloadServers();
    } catch (error) {
      debugLogger.error(
        `Error reconnecting to server '${selectedServer.name}':`,
        error,
      );
    } finally {
      setIsLoading(false);
    }
  }, [config, selectedServer, reloadServers]);

  // 【補足】承認ゲート対象サーバーを詳細画面から承認する。承認状態を永続化（mcpApprovals）し、
  // このセッションでも承認済みとして扱わせ（approveMcpServerForSession）、その後ディスカバリーをやり直す。
  // 起動時の MCPServerApprovalDialog（hooks/useMcpApproval.ts）と同じ保存先・キーを使う。
  const handleApprove = useCallback(async () => {
    if (!config || !selectedServer) return;

    try {
      setIsLoading(true);
      const approvals = loadMcpApprovals();
      const root = config.getWorkingDir();
      await approvals.setState(
        root,
        selectedServer.name,
        selectedServer.config,
        'approved',
      );
      config.approveMcpServerForSession(selectedServer.name);
      const toolRegistry = config.getToolRegistry();
      if (toolRegistry) {
        await toolRegistry.discoverToolsForServer(selectedServer.name);
      }
      await reloadServers();
    } catch (error) {
      debugLogger.error(
        `Error approving server '${selectedServer.name}':`,
        error,
      );
    } finally {
      setIsLoading(false);
    }
  }, [config, selectedServer, reloadServers]);

  // Enable server
  // サーバーを有効化する。
  // 【補足】無効化の手段が複数あるため、すべてを解除する:
  // 1. 拡張機能単位の無効化フラグ 2. ユーザー/ワークスペース設定の mcp.excluded
  // 3. 実行時 Config の除外リスト。その後ディスカバリーをやり直して一覧を再読み込みする。
  const handleEnableServer = useCallback(async () => {
    if (!config || !selectedServer) return;

    try {
      setIsLoading(true);

      const server = selectedServer;
      const settings = loadSettings();

      // Clear the extension-scoped disable flag, if any.
      // 拡張機能スコープの無効化フラグがあれば解除する。
      const extensionName = server.config.extensionName;
      if (extensionName) {
        config
          .getExtensionManager()
          ?.setMcpServerDisabled(extensionName, server.name, false);
      }

      // Remove from user and workspace exclusion lists
      // ユーザー設定とワークスペース設定の除外リストから取り除く。
      for (const scope of [SettingScope.User, SettingScope.Workspace]) {
        const scopeSettings = settings.forScope(scope).settings;
        const currentExcluded = scopeSettings.mcp?.excluded || [];

        if (currentExcluded.includes(server.name)) {
          const newExcluded = currentExcluded.filter(
            (name: string) => name !== server.name,
          );
          settings.setValue(scope, 'mcp.excluded', newExcluded);
        }
      }

      // Update runtime config exclusion list
      // 実行時の Config が持つ除外リストも更新する。
      const currentExcluded = config.getExcludedMcpServers() || [];
      const newExcluded = currentExcluded.filter(
        (name: string) => name !== server.name,
      );
      config.setExcludedMcpServers(newExcluded);

      // Rediscover tools for this server
      // このサーバーのツールを再ディスカバリーする。
      const toolRegistry = config.getToolRegistry();
      if (toolRegistry) {
        await toolRegistry.discoverToolsForServer(server.name);
      }

      // Reload server data
      // サーバーデータを再読み込みする。
      await reloadServers();
    } catch (error) {
      debugLogger.error(
        `Error enabling server '${selectedServer.name}':`,
        error,
      );
    } finally {
      setIsLoading(false);
    }
  }, [config, selectedServer, reloadServers]);

  // Handle disable/enable action
  // 無効化／有効化の操作を処理する（ServerDetailStep の onDisable から呼ばれ、現在の状態でトグルする）。
  const handleDisable = useCallback(async () => {
    if (!selectedServer) return;

    // If server is already disabled, enable it directly
    // すでに無効化されていれば、そのまま有効化する。
    // 【補足】`void` は Promise を待たずに捨てることを明示する書き方（未処理 Promise の lint 警告対策）。
    if (selectedServer.isDisabled) {
      void handleEnableServer();
    } else {
      // Automatically determine the scope and disable without showing selection dialog
      // スコープ選択画面を出さずに、スコープを自動判定して無効化する。
      // 【補足】そのため DisableScopeSelectStep（DISABLE_SCOPE_SELECT）へは現在遷移しない。
      try {
        setIsLoading(true);

        const server = selectedServer;
        const settings = loadSettings();

        // Extension servers are disabled via the extension-scoped preference
        // instead of user/workspace mcp.excluded settings.
        // 拡張機能のサーバーは、ユーザー/ワークスペース設定の mcp.excluded ではなく、
        // 拡張機能スコープの設定で無効化する。
        if (server.source === 'extension') {
          const extensionName = server.config.extensionName;
          const manager = config.getExtensionManager();
          if (!extensionName || !manager) {
            debugLogger.warn(
              `Cannot disable extension MCP server '${server.name}'`,
            );
            setIsLoading(false);
            return;
          }
          manager.setMcpServerDisabled(extensionName, server.name, true);
          await config.getToolRegistry()?.disconnectServer(server.name);
          // Drop the status entry so the footer health pill doesn't keep
          // counting an intentionally disabled server as offline.
          // 意図的に無効化したサーバーをフッターのヘルスピル（MCPHealthPill）がオフラインとして
          // 数え続けないよう、接続状態のエントリーを削除する。
          removeMCPServerStatus(server.name);
          await reloadServers();
          setIsLoading(false);
          return;
        }

        // Determine the scope based on server configuration location
        // サーバー設定の置き場所に基づいてスコープを決める（project 由来ならワークスペース、それ以外はユーザー）。
        let targetScope: 'user' | 'workspace' = 'user';
        if (server.source === 'project') {
          targetScope = 'workspace';
        }

        // Get current exclusion list for the target scope
        // 対象スコープの現在の除外リストを取得する。
        const scopeSettings = settings.forScope(
          targetScope === 'user' ? SettingScope.User : SettingScope.Workspace,
        ).settings;
        const currentExcluded = scopeSettings.mcp?.excluded || [];

        // If server is not already covered by an exclusion pattern, add it
        // 既存の除外パターンにまだ該当しない場合だけ、サーバー名を追加する。
        // 【補足】除外リストにはワイルドカード等のパターンも書けるため、単純な includes ではなく
        // matchesAnyServerPattern() で判定している。settings.setValue() は設定ファイルに書き込む。
        if (!matchesAnyServerPattern(server.name, currentExcluded)) {
          const newExcluded = [...currentExcluded, server.name];
          settings.setValue(
            targetScope === 'user' ? SettingScope.User : SettingScope.Workspace,
            'mcp.excluded',
            newExcluded,
          );
        }

        // Use new disableMcpServer method to disable server
        // 新しい disableMcpServer メソッドでサーバーを無効化する（接続を切り、ツールを登録解除する）。
        const toolRegistry = config.getToolRegistry();
        if (toolRegistry) {
          await toolRegistry.disableMcpServer(server.name);
        }

        // Reload server list
        // サーバー一覧を再読み込みする。
        await reloadServers();
      } catch (error) {
        debugLogger.error(
          `Error disabling server '${selectedServer.name}':`,
          error,
        );
      } finally {
        setIsLoading(false);
      }
    }
  }, [selectedServer, handleEnableServer, config, reloadServers]);

  // Execute disable after selecting scope
  // スコープ選択後に無効化を実行する（DisableScopeSelectStep の onSelectScope から呼ばれる）。
  const handleSelectDisableScope = useCallback(
    async (scope: 'user' | 'workspace') => {
      if (!config || !selectedServer) return;

      try {
        setIsLoading(true);

        const server = selectedServer;
        const settings = loadSettings();

        // Get current exclusion list
        // 現在の除外リストを取得する。
        const scopeSettings = settings.forScope(
          scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        ).settings;
        const currentExcluded = scopeSettings.mcp?.excluded || [];

        // If server is not already covered by an exclusion pattern, add it
        // 既存の除外パターンにまだ該当しない場合だけ、サーバー名を追加する。
        if (!matchesAnyServerPattern(server.name, currentExcluded)) {
          const newExcluded = [...currentExcluded, server.name];
          settings.setValue(
            scope === 'user' ? SettingScope.User : SettingScope.Workspace,
            'mcp.excluded',
            newExcluded,
          );
        }

        // Use new disableMcpServer method to disable server
        // 新しい disableMcpServer メソッドでサーバーを無効化する。
        const toolRegistry = config.getToolRegistry();
        if (toolRegistry) {
          await toolRegistry.disableMcpServer(server.name);
        }

        // Reload server list
        // サーバー一覧を再読み込みする。
        await reloadServers();

        // Return to server detail page
        // サーバー詳細画面に戻る。
        handleNavigateBack();
      } catch (error) {
        debugLogger.error(
          `Error disabling server '${selectedServer.name}':`,
          error,
        );
      } finally {
        setIsLoading(false);
      }
    },
    [config, selectedServer, handleNavigateBack, reloadServers],
  );

  // Render step header
  // ステップごとのヘッダーを描画する（既定はサーバー一覧用の「Manage MCP servers」と件数）。
  const renderStepHeader = useCallback(() => {
    const currentStep = getCurrentStep();
    let headerText = (
      <Box flexDirection="column">
        <Text color={theme.text.accent} bold>
          {t('Manage MCP servers')}
        </Text>
        <Text color={theme.text.secondary}>
          {servers.length} {servers.length === 1 ? t('server') : t('servers')}
        </Text>
      </Box>
    );

    switch (currentStep) {
      case MCP_MANAGEMENT_STEPS.SERVER_DETAIL:
        headerText = (
          <Box>
            <Text color={theme.text.accent} bold>
              {selectedServer?.name || t('Server Detail')}
            </Text>
          </Box>
        );
        break;
      case MCP_MANAGEMENT_STEPS.TOOL_LIST:
        headerText = (
          <Box flexDirection="column">
            <Text color={theme.text.accent} bold>
              {t('Tools for {{serverName}}', {
                serverName: selectedServer?.name || 'Server',
              })}
            </Text>
            <Text color={theme.text.secondary}>
              ({getServerTools().length}{' '}
              {getServerTools().length === 1 ? t('tool') : t('tools')})
            </Text>
          </Box>
        );
        break;
      case MCP_MANAGEMENT_STEPS.TOOL_DETAIL:
        headerText = (
          <Box flexDirection="column">
            <Box>
              <Text color={theme.text.accent} bold>
                {selectedTool?.name || t('Tool Detail')}
              </Text>
              {selectedTool?.annotations?.destructiveHint && (
                <Text color={theme.status.error}>[{t('destructive')}]</Text>
              )}
              {selectedTool?.annotations?.idempotentHint && (
                <Text color={theme.status.warning}>[{t('idempotent')}]</Text>
              )}
              {selectedTool?.annotations?.readOnlyHint && (
                <Text color={theme.status.success}>[{t('read-only')}]</Text>
              )}
              {selectedTool?.annotations?.openWorldHint && (
                <Text color={theme.text.primary}>[{t('open-world')}]</Text>
              )}
            </Box>
            <Text color={theme.text.secondary}>
              {selectedTool?.serverName || t('Server')}
            </Text>
          </Box>
        );
        break;
      case MCP_MANAGEMENT_STEPS.RESOURCE_LIST:
        headerText = (
          <Box flexDirection="column">
            <Text color={theme.text.accent} bold>
              {t('Resources for {{serverName}}', {
                serverName: selectedServer?.name || 'Server',
              })}
            </Text>
            <Text color={theme.text.secondary}>
              ({getServerResources().length}{' '}
              {getServerResources().length === 1
                ? t('resource')
                : t('resources')}
              )
            </Text>
          </Box>
        );
        break;
      case MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL:
        headerText = (
          <Box flexDirection="column">
            <Text color={theme.text.accent} bold wrap="truncate">
              {selectedResource?.uri || t('Resource Detail')}
            </Text>
            <Text color={theme.text.secondary}>
              {selectedResource?.serverName || t('Server')}
            </Text>
          </Box>
        );
        break;
      case MCP_MANAGEMENT_STEPS.AUTHENTICATE:
        headerText = (
          <Box>
            <Text color={theme.text.accent} bold>
              {t('OAuth Authentication')}
            </Text>
          </Box>
        );
        break;
      case MCP_MANAGEMENT_STEPS.SERVER_LIST:
      default:
        break;
    }

    return headerText;
  }, [
    getCurrentStep,
    selectedServer,
    selectedTool,
    selectedResource,
    getServerTools,
    getServerResources,
    servers,
  ]);

  // Render step content
  // ステップごとの本文を描画する。現在のステップに応じて steps/*.tsx のコンポーネントを切り替える。
  // 【補足】読み込み中は本文の代わりに「Loading...」を表示する。各ステップには親のハンドラーを
  // コールバック props として渡し、データ取得・永続化は親（このコンポーネント）に集約している。
  const renderStepContent = useCallback(() => {
    if (isLoading) {
      return <Text color={theme.text.secondary}>{t('Loading...')}</Text>;
    }

    const currentStep = getCurrentStep();

    switch (currentStep) {
      case MCP_MANAGEMENT_STEPS.SERVER_LIST:
        return (
          <ServerListStep servers={servers} onSelect={handleSelectServer} />
        );

      case MCP_MANAGEMENT_STEPS.SERVER_DETAIL:
        return (
          <ServerDetailStep
            server={selectedServer}
            onViewTools={handleViewTools}
            onViewResources={handleViewResources}
            onApprove={handleApprove}
            onReconnect={handleReconnect}
            onDisable={handleDisable}
            onAuthenticate={handleAuthenticate}
            onClearAuth={handleClearAuth}
            onBack={handleNavigateBack}
          />
        );

      case MCP_MANAGEMENT_STEPS.DISABLE_SCOPE_SELECT:
        return (
          <DisableScopeSelectStep
            server={selectedServer}
            onSelectScope={handleSelectDisableScope}
            onBack={handleNavigateBack}
          />
        );

      case MCP_MANAGEMENT_STEPS.TOOL_LIST:
        return (
          <ToolListStep
            tools={getServerTools()}
            serverName={selectedServer?.name || ''}
            onSelect={handleSelectTool}
            onBack={handleNavigateBack}
          />
        );

      case MCP_MANAGEMENT_STEPS.TOOL_DETAIL:
        return (
          <ToolDetailStep tool={selectedTool} onBack={handleNavigateBack} />
        );

      case MCP_MANAGEMENT_STEPS.RESOURCE_LIST:
        return (
          <ResourceListStep
            resources={getServerResources()}
            serverName={selectedServer?.name || ''}
            onSelect={handleSelectResource}
            onBack={handleNavigateBack}
          />
        );

      case MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL:
        return (
          <ResourceDetailStep
            resource={selectedResource}
            onBack={handleNavigateBack}
          />
        );

      // 【補足】認証画面から戻るときは、トークン有無や接続状態が変わっている可能性があるので一覧を再読み込みする。
      case MCP_MANAGEMENT_STEPS.AUTHENTICATE:
        return (
          <AuthenticateStep
            server={selectedServer}
            onBack={() => {
              handleNavigateBack();
              void reloadServers();
            }}
          />
        );

      default:
        return (
          <Box>
            <Text color={theme.status.error}>{t('Unknown step')}</Text>
          </Box>
        );
    }
  }, [
    isLoading,
    getCurrentStep,
    servers,
    selectedServer,
    selectedTool,
    selectedResource,
    handleSelectServer,
    handleViewTools,
    handleViewResources,
    handleReconnect,
    handleDisable,
    handleApprove,
    handleAuthenticate,
    handleClearAuth,
    handleNavigateBack,
    handleSelectTool,
    handleSelectResource,
    handleSelectDisableScope,
    getServerTools,
    getServerResources,
    reloadServers,
  ]);

  // Render step footer
  // ステップごとのフッター（操作キーのヒント）を描画する。
  const renderStepFooter = useCallback(() => {
    const currentStep = getCurrentStep();
    let footerText = '';

    switch (currentStep) {
      case MCP_MANAGEMENT_STEPS.SERVER_LIST:
        if (servers.length === 0) {
          footerText = t('Esc to close');
        } else {
          footerText = t('↑↓ to navigate · Enter to select · Esc to close');
        }
        break;
      case MCP_MANAGEMENT_STEPS.SERVER_DETAIL:
        footerText = t('↑↓ to navigate · Enter to select · Esc to back');
        break;
      case MCP_MANAGEMENT_STEPS.DISABLE_SCOPE_SELECT:
        footerText = t('↑↓ to navigate · Enter to confirm · Esc to back');
        break;
      case MCP_MANAGEMENT_STEPS.TOOL_LIST:
        footerText = t('↑↓ to navigate · Enter to select · Esc to back');
        break;
      case MCP_MANAGEMENT_STEPS.TOOL_DETAIL:
        footerText = t('Esc to back');
        break;
      case MCP_MANAGEMENT_STEPS.RESOURCE_LIST:
        footerText = t('↑↓ to navigate · Enter to select · Esc to back');
        break;
      case MCP_MANAGEMENT_STEPS.RESOURCE_DETAIL:
        footerText = t('Esc to back');
        break;
      case MCP_MANAGEMENT_STEPS.AUTHENTICATE:
        footerText = t('Esc to go back');
        break;
      default:
        footerText = t('Esc to close');
    }

    return (
      <Box>
        <Text color={theme.text.secondary}>{footerText}</Text>
      </Box>
    );
  }, [getCurrentStep, servers.length]);

  // ESC key handler - only close dialog, child components handle back navigation to avoid duplicate triggers
  // Esc キーのハンドラー。ここではダイアログを閉じる処理だけを行う。二重に発火しないよう、
  // 「戻る」操作は子コンポーネント側で処理する。
  // 【補足】サーバー一覧画面（最初の画面）にいるときだけ onClose() でダイアログ自体を閉じる。
  useKeypress(
    (key) => {
      if (
        key.name === 'escape' &&
        getCurrentStep() === MCP_MANAGEMENT_STEPS.SERVER_LIST
      ) {
        onClose();
      }
    },
    { isActive: true },
  );

  return (
    <Box
      borderStyle="round"
      borderColor={theme.border.default}
      flexDirection="column"
      gap={1}
      padding={1}
      width="100%"
    >
      {renderStepHeader()}
      {renderStepContent()}
      {renderStepFooter()}
    </Box>
  );
};
