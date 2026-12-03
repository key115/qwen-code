/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: カテゴリ別に分かれたツール定義（infrastructure / session / agent /
// workspaceRead / workspaceWrite）を 1 つの配列に集める。createServeBridgeMcpServer.ts から呼ばれる。
// 各カテゴリ関数は state をクロージャ（closure）で捕まえたツールを返すため、全ツールが同じ状態を共有する。
import type { SdkMcpToolDefinition } from '../../tool.js';
import type { BridgeState } from '../types.js';
import { infrastructureTools } from './infrastructure.js';
import { sessionTools } from './session.js';
import { agentTools } from './agent.js';
import { workspaceReadTools } from './workspaceRead.js';
import { workspaceWriteTools } from './workspaceWrite.js';

/**
 * Collect all MCP tool definitions for the serve-bridge.
 * 日本語: serve-bridge の全 MCP ツール定義を集める。
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
export function allTools(state: BridgeState): Array<SdkMcpToolDefinition<any>> {
  return [
    ...infrastructureTools(state),
    ...sessionTools(state),
    ...agentTools(state),
    ...workspaceReadTools(state),
    ...workspaceWriteTools(state),
  ];
}
