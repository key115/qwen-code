/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Control Context
 *
 * Layer 1 of the control plane architecture. Provides shared, session-scoped
 * state for all controllers and services, eliminating the need for prop
 * drilling. Mutable fields are intentionally exposed so controllers can track
 * runtime state (e.g. permission mode, active MCP clients).
 *
 * 日本語
 * Control Context（制御コンテキスト）
 *
 * 制御プレーン（control plane）アーキテクチャの第 1 層。すべてのコントローラーとサービスに対して、
 * セッション単位で共有される状態を提供し、値を引数で何段もバケツリレーする（prop drilling）必要をなくす。
 * 可変フィールドは意図的に公開しており、コントローラーが実行時の状態
 * （例: 権限モード、アクティブな MCP クライアント）を記録できるようにしている。
 */

// 【補足】このファイルの役割: SDK と CLI 間の制御プロトコル（control_request / control_response）を処理する
// コントローラー群が共有する「セッション文脈」オブジェクトを定義する。
// 生成元: packages/cli/src/nonInteractive/session.ts（Session が new ControlContext(...) し、
// ControlDispatcher と ControlService に同じインスタンスを渡す）。
// 層構造: ControlContext（第 1 層: 共有状態）→ ControlDispatcher（第 2 層: プロトコルのルーティング。
// controllers/* のドメイン別コントローラーを保持）→ ControlService（第 3 層: CLI 内部向けプログラム API）。
import type { Config, MCPServerConfig } from '@qwen-code/qwen-code-core';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { StreamJsonOutputAdapter } from '../io/StreamJsonOutputAdapter.js';
import type { PermissionMode } from '../types.js';
import type { LoadedSettings } from '../../config/settings.js';

/**
 * Control Context interface
 *
 * Provides shared access to session-scoped resources and mutable state
 * for all controllers across both ControlDispatcher (protocol routing) and
 * ControlService (programmatic API).
 *
 * 日本語
 * Control Context インターフェース
 *
 * ControlDispatcher（プロトコルのルーティング）と ControlService（プログラムから使う API）の
 * 両方にまたがるすべてのコントローラーに対し、セッション単位のリソースと可変状態への共有アクセスを提供する。
 *
 * 【補足】主なフィールド:
 * - config / settings: CLI の設定。abortSignal: セッション全体の中断シグナル（AbortSignal）。
 * - getActiveTurnAbortSignal: 現在実行中のターン（1 回の問い合わせ）専用の中断シグナルを取得する関数。
 * - permissionMode: ツール実行の権限モード（SDK の set_permission_mode で変更される）。
 * - sdkCanUseToolTimeoutMs: SDK へ can_use_tool（ツール実行許可）を問い合わせる際のタイムアウト。
 * - sdkMcpServers: SDK プロセス内で動く MCP サーバー名の集合。mcpClients: 接続済み MCP クライアント。
 * - inputClosed: stdin が閉じられたか（閉じた後は SDK へのリクエスト送信ができない）。
 * - `?:` の付いたプロパティはオプショナル（undefined になりうる）。`readonly` は再代入不可（Java の final 相当）。
 */
export interface IControlContext {
  readonly config: Config;
  readonly streamJson: StreamJsonOutputAdapter;
  readonly sessionId: string;
  readonly abortSignal: AbortSignal;
  readonly getActiveTurnAbortSignal?: () => AbortSignal | undefined;
  readonly debugMode: boolean;
  readonly settings: LoadedSettings;

  permissionMode: PermissionMode;
  sdkCanUseToolTimeoutMs?: number;
  sdkMcpServers: Set<string>;
  mcpClients: Map<string, { client: Client; config: MCPServerConfig }>;
  inputClosed: boolean;

  waitForInitialization?: () => Promise<void>;
  onInterrupt?: () => void;
  /**
   * Continue the most recent unfinished turn (continue_last_turn control
   * request). Resolves with `{ accepted, interruption }`; the resumed
   * turn's output flows through the regular stream afterwards.
   *
   * 日本語
   * 直近の未完了ターンを再開する（continue_last_turn 制御リクエスト）。
   * `{ accepted, interruption }` で解決（resolve）し、再開したターンの出力はその後、通常のストリームに流れる。
   */
  onContinueLastTurn?: () => Promise<Record<string, unknown>>;
}

/**
 * Control Context implementation
 *
 * 日本語
 * Control Context の実装。
 * 【補足】コンストラクタは options オブジェクト 1 つで受け取る（名前付き引数の代わり）。
 * permissionMode 未指定時は 'default'、debugMode は Config から取得し、MCP 関連の集合/Map は空で初期化する。
 */
export class ControlContext implements IControlContext {
  readonly config: Config;
  readonly streamJson: StreamJsonOutputAdapter;
  readonly sessionId: string;
  readonly abortSignal: AbortSignal;
  readonly getActiveTurnAbortSignal?: () => AbortSignal | undefined;
  readonly debugMode: boolean;
  readonly settings: LoadedSettings;

  permissionMode: PermissionMode;
  sdkCanUseToolTimeoutMs?: number;
  sdkMcpServers: Set<string>;
  mcpClients: Map<string, { client: Client; config: MCPServerConfig }>;
  inputClosed: boolean;

  waitForInitialization?: () => Promise<void>;
  onInterrupt?: () => void;
  onContinueLastTurn?: () => Promise<Record<string, unknown>>;

  constructor(options: {
    config: Config;
    streamJson: StreamJsonOutputAdapter;
    sessionId: string;
    abortSignal: AbortSignal;
    getActiveTurnAbortSignal?: () => AbortSignal | undefined;
    settings: LoadedSettings;
    permissionMode?: PermissionMode;
    waitForInitialization?: () => Promise<void>;
    onInterrupt?: () => void;
    onContinueLastTurn?: () => Promise<Record<string, unknown>>;
  }) {
    this.config = options.config;
    this.streamJson = options.streamJson;
    this.sessionId = options.sessionId;
    this.abortSignal = options.abortSignal;
    this.getActiveTurnAbortSignal = options.getActiveTurnAbortSignal;
    this.debugMode = options.config.getDebugMode();
    this.settings = options.settings;
    this.permissionMode = options.permissionMode || 'default';
    this.sdkMcpServers = new Set();
    this.mcpClients = new Map();
    this.inputClosed = false;
    this.waitForInitialization = options.waitForInitialization;
    this.onInterrupt = options.onInterrupt;
    this.onContinueLastTurn = options.onContinueLastTurn;
  }
}
