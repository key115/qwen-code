/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  MCPServerConfig,
  MCPServerStatus,
} from '@qwen-code/qwen-code-core';

/**
 * MCP管理步骤定义
 */
export const MCP_MANAGEMENT_STEPS = {
  SERVER_LIST: 'server-list',
  SERVER_DETAIL: 'server-detail',
  DISABLE_SCOPE_SELECT: 'disable-scope-select',
  TOOL_LIST: 'tool-list',
  TOOL_DETAIL: 'tool-detail',
  RESOURCE_LIST: 'resource-list',
  RESOURCE_DETAIL: 'resource-detail',
  AUTHENTICATE: 'authenticate', // OAuth 认证步骤
} as const;

export type MCPManagementStep =
  (typeof MCP_MANAGEMENT_STEPS)[keyof typeof MCP_MANAGEMENT_STEPS];

/**
 * MCP服务器显示信息
 */
export interface MCPServerDisplayInfo {
  /** 服务器名称 （サーバー名） */
  name: string;
  /** 连接状态 （接続状態） */
  status: MCPServerStatus;
  /** 来源类型 （設定の出所の種類） */
  // 【補足】文字列リテラルのユニオン型。この 5 種類以外の値は代入できない（Java の enum の代わりに使われる）。
  source: 'user' | 'project' | 'workspace' | 'system' | 'extension';
  /** 配置文件路径 （設定ファイルのパス） */
  // 【補足】`?:` はオプショナルプロパティ（値が無い場合は undefined）。
  configPath?: string;
  /** 服务器配置 （サーバー設定） */
  config: MCPServerConfig;
  /** 工具数量 （ツール数） */
  toolCount: number;
  /** 无效工具数量（缺少name或description） （無効なツールの数。name または description が欠けているもの） */
  invalidToolCount?: number;
  /** Prompt数量 （プロンプト数） */
  promptCount: number;
  /** Resource数量 （リソース数） */
  resourceCount: number;
  /** 错误信息 （エラーメッセージ） */
  errorMessage?: string;
  /** 是否被禁用（在排除列表中） （無効化されているか。除外リストに含まれているか） */
  isDisabled: boolean;
  /** 是否存储有 OAuth 认证信息 （OAuth 認証情報（トークン）が保存されているか） */
  hasOAuthTokens?: boolean;
  /** 未连接且需要（重新）认证：连接时收到 401，或声明了 OAuth 但无已存 token （未接続で（再）認証が必要か: 接続時に 401 を受けた、または OAuth を宣言しているのに保存済みトークンが無い場合） */
  requiresAuth?: boolean;
  /**
   * 对于受门控（gated，#4615）但尚未审批的 server：discovery 跳过它（保持
   * disconnected）的原因。`pending`=等待首次/重新审批，`rejected`=已被拒绝。
   * 仅 gated scope 有值，其余为 undefined。
   *
   * 日本語
   * 承認ゲート（gated、#4615）の対象でまだ承認されていないサーバーについて、
   * ディスカバリー（discovery）がそれをスキップした（disconnected のままにした）理由。
   * `pending` = 初回承認／再承認待ち、`rejected` = 拒否済み。
   * ゲート対象のスコープでのみ値が入り、それ以外は undefined。
   * 【補足】ワークスペース（プロジェクト）側で宣言された MCP サーバーは、勝手にコマンドを
   * 実行されないよう、ユーザーが MCPServerApprovalDialog で承認するまで起動されない。
   */
  approvalState?: 'pending' | 'rejected';
}

/**
 * MCP工具显示信息
 *
 * 日本語
 * MCP ツールの表示用情報。
 */
export interface MCPToolDisplayInfo {
  /** 工具名称 （ツール名） */
  name: string;
  /** 工具描述 （ツールの説明） */
  description?: string;
  /** 所属服务器 （所属するサーバー名） */
  serverName: string;
  /** 工具schema （ツールの入力スキーマ（JSON Schema）） */
  schema?: object;
  /** 工具注解 （ツールのアノテーション） */
  // 【補足】MCP 仕様の ToolAnnotations。readOnlyHint（読み取り専用）、destructiveHint（破壊的操作）、
  // idempotentHint（冪等）、openWorldHint（外部世界と相互作用する）などのヒントで、steps/ToolListStep.tsx の
  // 各行と、ツール詳細画面のヘッダー（MCPManagementDialog.tsx の renderStepHeader()）で表示される。
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  /** 工具是否有效（有name和description才能被LLM调用） （ツールが有効か。name と description の両方があって初めて LLM から呼び出せる） */
  isValid: boolean;
  /** 无效原因（当isValid为false时） （無効な理由。isValid が false のときに設定） */
  invalidReason?: string;
}

/**
 * MCP Resource显示信息
 *
 * 日本語
 * MCP リソースの表示用情報。
 */
export interface MCPResourceDisplayInfo {
  /** 资源 URI（在对话中通过 @server:uri 引用） （リソースの URI。会話中では @server:uri の形で参照する） */
  uri: string;
  /** 资源名称 （リソース名） */
  name?: string;
  /** 资源标题（更友好的展示名，若有） （リソースのタイトル。より分かりやすい表示名があれば） */
  title?: string;
  /** 资源描述 （リソースの説明） */
  description?: string;
  /** MIME 类型 （MIME タイプ） */
  mimeType?: string;
  /** 资源大小（字节） （リソースのサイズ（バイト）） */
  size?: number;
  /** 所属服务器 （所属するサーバー名） */
  serverName: string;
}

/**
 * MCP Prompt显示信息
 *
 * 日本語
 * MCP プロンプトの表示用情報。
 */
export interface MCPPromptDisplayInfo {
  /** Prompt名称 （プロンプト名） */
  name: string;
  /** Prompt描述 （プロンプトの説明） */
  description?: string;
  /** 所属服务器 （所属するサーバー名） */
  serverName: string;
  /** 参数定义 （引数の定義） */
  arguments?: Array<{
    name: string;
    description?: string;
    required?: boolean;
  }>;
}

/**
 * 分组后的服务器列表
 *
 * 日本語
 * 出所（source）ごとにグループ化したサーバー一覧。utils.ts の groupServersBySource() が生成する。
 */
export interface GroupedServers {
  /** 来源标识 （出所の識別子） */
  source: string;
  /** 来源显示名称 （出所の表示名） */
  displayName: string;
  /** 配置文件路径 （設定ファイルのパス） */
  configPath?: string;
  /** 服务器列表 （サーバー一覧） */
  servers: MCPServerDisplayInfo[];
}

/**
 * ServerListStep组件属性
 *
 * 日本語
 * ServerListStep コンポーネントの props。
 */
export interface ServerListStepProps {
  /** 服务器列表 （サーバー一覧） */
  servers: MCPServerDisplayInfo[];
  /** 选择回调 （選択時のコールバック） */
  // 【補足】関数型の書き方。Java の関数型インターフェース（Consumer<Integer> など）に相当する。
  onSelect: (index: number) => void;
}

/**
 * ServerDetailStep 组件属性
 *
 * 日本語
 * ServerDetailStep コンポーネントの props。
 * 【補足】オプショナルなコールバック（onReconnect など）が渡されない場合、その操作は詳細画面の
 * メニューに表示されない。
 */
export interface ServerDetailStepProps {
  /** 选中的服务器 （選択中のサーバー） */
  server: MCPServerDisplayInfo | null;
  /** 查看工具列表回调 （ツール一覧を表示するコールバック） */
  onViewTools: () => void;
  /** 查看资源列表回调 （リソース一覧を表示するコールバック） */
  onViewResources?: () => void;
  /** 重新连接回调 （再接続のコールバック） */
  onReconnect?: () => void;
  /** 审批服务器回调（解除 needs-approval 门控） （サーバーを承認するコールバック。needs-approval ゲートを解除する） */
  onApprove?: () => void;
  /** 禁用服务器回调 （サーバーを無効化するコールバック） */
  onDisable?: () => void;
  /** OAuth 认证回调 （OAuth 認証のコールバック） */
  onAuthenticate?: () => void;
  /** 清空认证信息回调 （認証情報を消去するコールバック） */
  onClearAuth?: () => void;
  /** 返回回调 （前の画面に戻るコールバック） */
  onBack: () => void;
  /** 是否响应键盘输入（默认 true） （キーボード入力に反応するか。既定は true） */
  isActive?: boolean;
}

/**
 * DisableScopeSelectStep组件属性
 *
 * 日本語
 * DisableScopeSelectStep コンポーネントの props。
 */
export interface DisableScopeSelectStepProps {
  /** 选中的服务器 （選択中のサーバー） */
  server: MCPServerDisplayInfo | null;
  /** 选择 scope 回调 （スコープ選択時のコールバック） */
  // 【補足】無効化の設定をユーザー設定（user）とワークスペース設定（workspace）のどちらに書き込むかを選ぶ。
  onSelectScope: (scope: 'user' | 'workspace') => void;
  /** 返回回调 （前の画面に戻るコールバック） */
  onBack: () => void;
}

/**
 * ToolListStep组件属性
 *
 * 日本語
 * ToolListStep コンポーネントの props。
 */
export interface ToolListStepProps {
  /** 工具列表 （ツール一覧） */
  tools: MCPToolDisplayInfo[];
  /** 服务器名称 （サーバー名） */
  serverName: string;
  /** 选择回调 （選択時のコールバック） */
  onSelect: (tool: MCPToolDisplayInfo) => void;
  /** 返回回调 （前の画面に戻るコールバック） */
  onBack: () => void;
  /** 是否响应键盘输入（默认 true） （キーボード入力に反応するか。既定は true） */
  isActive?: boolean;
}

/**
 * ToolDetailStep 组件属性
 *
 * 日本語
 * ToolDetailStep コンポーネントの props。
 */
export interface ToolDetailStepProps {
  /** 工具信息 （ツール情報） */
  tool: MCPToolDisplayInfo | null;
  /** 返回回调 （前の画面に戻るコールバック） */
  onBack: () => void;
  /** 是否响应键盘输入（默认 true） （キーボード入力に反応するか。既定は true） */
  isActive?: boolean;
}

/**
 * ResourceListStep 组件属性
 *
 * 日本語
 * ResourceListStep コンポーネントの props。
 */
export interface ResourceListStepProps {
  /** 资源列表 （リソース一覧） */
  resources: MCPResourceDisplayInfo[];
  /** 服务器名称 （サーバー名） */
  serverName: string;
  /** 选择回调 （選択時のコールバック） */
  onSelect: (resource: MCPResourceDisplayInfo) => void;
  /** 返回回调 （前の画面に戻るコールバック） */
  onBack: () => void;
  /** 是否响应键盘输入（默认 true） （キーボード入力に反応するか。既定は true） */
  isActive?: boolean;
}

/**
 * ResourceDetailStep 组件属性
 *
 * 日本語
 * ResourceDetailStep コンポーネントの props。
 */
export interface ResourceDetailStepProps {
  /** 资源信息 （リソース情報） */
  resource: MCPResourceDisplayInfo | null;
  /** 返回回调 （前の画面に戻るコールバック） */
  onBack: () => void;
  /** 是否响应键盘输入（默认 true） （キーボード入力に反応するか。既定は true） */
  isActive?: boolean;
}

/**
 * AuthenticateStep 组件属性
 *
 * 日本語
 * AuthenticateStep コンポーネントの props。
 */
export interface AuthenticateStepProps {
  /** 服务器信息 （サーバー情報） */
  server: MCPServerDisplayInfo | null;
  /** 返回回调 （前の画面に戻るコールバック） */
  onBack: () => void;
  /** 是否响应键盘输入（默认 true） （キーボード入力に反応するか。既定は true） */
  isActive?: boolean;
}

/**
 * MCP管理对话框属性
 *
 * 日本語
 * MCP 管理ダイアログの props。DialogManager.tsx から onClose={uiActions.closeMcpDialog} で渡される。
 */
export interface MCPManagementDialogProps {
  /** 关闭回调 （ダイアログを閉じるコールバック） */
  onClose: () => void;
}
