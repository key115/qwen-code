/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Agent definition / info shapes (WIRE).
 *
 * 日本語
 * エージェント（サブエージェント）の定義・情報を表すデータ型（ワイヤー＝CLI ↔ SDK 間を流れる形）。
 *
 * 【補足】このファイルの役割: SDK 利用者が CLI にサブエージェントを渡すときの定義（AgentDefinition）と、
 * CLI が SDK に返す利用可能エージェント一覧の要素（AgentInfo）の型を定める。
 * 型だけを持ち実行時コードは無い（`import type` / `export type` のみ）。wire/index.ts 経由で
 * protocol/index.ts から公開される。
 */
import type { McpServerConfigForProcessTransport } from './mcp.js';
import type { EffortLevel } from './common.js';
import type { PermissionMode } from './permissions.js';
// 【補足】サブエージェントが使う MCP サーバーの指定。文字列なら既存の設定済みサーバー名を参照、
// オブジェクトなら「サーバー名 → 接続設定」をその場で定義する（ユニオン型 `A | B` はどちらかの型を取る）。
export type AgentMcpServerSpec = string | Record<string, McpServerConfigForProcessTransport>;
// 【補足】サブエージェント 1 体の定義。description は親エージェントが「どのエージェントに任せるか」を
// 判断するための説明、prompt はそのエージェントのシステムプロンプト。tools / disallowedTools で
// 使えるツールを許可・禁止し、model・effort・maxTurns・permissionMode などで挙動を上書きする。
// `?` 付きのフィールドは省略可能（Java の Optional に近いが、値は単に undefined になる）。
// 名前に _EXPERIMENTAL が付くものは実験的機能で、将来変わる可能性がある。
export type AgentDefinition = {
    description: string;
    tools?: string[];
    disallowedTools?: string[];
    prompt: string;
    model?: string;
    mcpServers?: AgentMcpServerSpec[];
    criticalSystemReminder_EXPERIMENTAL?: string;
    skills?: string[];
    initialPrompt?: string;
    maxTurns?: number;
    background?: boolean;
    memory?: 'user' | 'project' | 'local';
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
};
// 【補足】CLI から SDK へ返す「利用可能なエージェント」の概要情報（一覧表示用の最小限の項目）。
export type AgentInfo = {
    name: string;
    description: string;
    model?: string;
};