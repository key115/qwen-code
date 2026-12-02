// 【補足】このファイルの役割: MCP（Model Context Protocol）サーバー管理 API の型を、自動生成スキーマ
// （generated/managed-agent-api.ts）から別名として切り出す。managed-agent-provider.ts の mcpManagement、
// managed-mcp-command-storage.ts、use-managed-mcp-management.ts、ManagedMcpManagerPage.tsx が参照する。
import type { components } from './generated/managed-agent-api';

type Schemas = components['schemas'];

export type ManagedMcpServerPin = Schemas['ManagedMcpServerPin'];
export type ManagedMcpManagementSnapshot =
  Schemas['ManagedMcpManagementSnapshot'];
export type ManagedMcpManagementOperation =
  Schemas['ManagedMcpManagementOperation'];
// 【補足】操作種別（add/edit/remove/enable/disable/reload/restart）を操作型の action プロパティ型から取り出す。
export type ManagedMcpManagementAction =
  ManagedMcpManagementOperation['action'];
// 【補足】UI が組み立てるコマンド本体。sessionId や requestId・idempotencyKey は送信時に
// プロバイダー側が付与するため Omit で除外している。
export type ManagedMcpManagementCommand = Omit<
  Schemas['WebShellMcpManagementSubmit'],
  'sessionId' | 'requestId' | 'idempotencyKey'
>;
