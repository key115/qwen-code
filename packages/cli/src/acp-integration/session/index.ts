/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）セッション関連モジュールの公開窓口（barrel ファイル）。
// session/ 配下の型・Emitter・HistoryReplayer・SubAgentTracker・Session を再エクスポートし、
// acpAgent.ts などの利用側が個々のファイルパスを意識せず import できるようにする。
// Java のパッケージと違い ESM ではファイル単位でモジュールになるため、このような集約ファイルを置くことが多い。

/**
 * Session module for ACP/Zed integration.
 *
 * This module provides a modular architecture for handling session events:
 * - **Emitters**: Unified event emission (MessageEmitter, ToolCallEmitter, PlanEmitter)
 * - **HistoryReplayer**: Replays session history using unified emitters
 * - **SubAgentTracker**: Tracks sub-agent tool events using unified emitters
 *
 * The key benefit is that all event emission goes through the same emitters,
 * ensuring consistency between normal flow, history replay, and sub-agent events.
 *
 * 日本語
 * ACP / Zed 連携向けのセッションモジュール。
 *
 * セッションイベントを扱うためのモジュール構成を提供する:
 * - **Emitters**: イベント送出を一元化する（MessageEmitter, ToolCallEmitter, PlanEmitter）
 * - **HistoryReplayer**: 統一された Emitter を使ってセッション履歴を再生（replay）する
 * - **SubAgentTracker**: 統一された Emitter を使ってサブエージェントのツールイベントを追跡する
 *
 * 最大の利点は、すべてのイベント送出が同じ Emitter を通ること。これにより通常フロー・履歴再生・
 * サブエージェントのイベントの間で、クライアントに届く形式の一貫性が保たれる。
 */

// Types
// 型（`export type` は型情報のみの再エクスポートで、実行時には消える）
export type {
  SessionContext,
  SessionUpdateSender,
  ToolCallStartParams,
  ToolCallResultParams,
  TodoItem,
  ResolvedToolMetadata,
} from './types.js';

// Emitters
// イベント送出クラス群
export { BaseEmitter } from './emitters/base-emitter.js';
export { MessageEmitter } from './emitters/MessageEmitter.js';
export { PlanEmitter } from './emitters/PlanEmitter.js';
export { ToolCallEmitter } from './emitters/tool-call-emitter.js';

// Components
// コンポーネント（履歴再生・サブエージェント追跡）
export { HistoryReplayer } from './history-replayer.js';
export { SubAgentTracker } from './SubAgentTracker.js';

// Main Session class
// メインの Session クラス
export { Session } from './Session.js';
