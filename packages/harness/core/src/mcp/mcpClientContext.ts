/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ElicitRequest, ElicitResult } from '@modelcontextprotocol/client';
import type { EnvironmentSanitizationConfig } from '../services/environmentSanitization.js';
import type { Unsubscribe } from '../utils/workspaceContext.js';

// 【補足】このファイルの役割: MCP クライアントが「ホスト（CLI/デーモン）」に頼るサービス群を
// 1 つのオブジェクトにまとめる。MCP 側のコードは Config 全体ではなくこの McpClientContext だけを
// 参照するので、MCP 層とアプリ本体の依存関係が細く保たれる。
// 生成は mcpManager.ts の McpManager（プロセス共有プール）が行い、各 MCP クライアント
// （client/mcpClient.ts）やコネクター（connector/types.ts の McpConnectorContext.cliConfig）に渡される。

// 【補足】Elicitation（MCP サーバーがツール実行中にユーザーへ追加入力を求める仕組み）を
// UI 側へ橋渡しするインターフェース。elicitation.ts の McpElicitationHost が保持して使う。
// requestElicitation はユーザーの回答（承諾/拒否/キャンセルと入力内容）を Promise で返す。
export interface ElicitationBridge {
  requestElicitation(
    serverName: string,
    params: ElicitRequest['params'],
    signal?: AbortSignal,
  ): Promise<ElicitResult>;
  notifyElicitationComplete?(serverName: string, elicitationId: string): void;
}

/** Host services an MCP client needs. */
// （MCP クライアントが必要とするホスト側のサービス）
// 【補足】sanitizationConfig: stdio サーバー起動時に子プロセスへ渡す環境変数から秘密情報を除く設定。
// emitDiagnostic: 診断メッセージ（警告など）を UI/ログへ出す。isTrustedFolder: 作業フォルダーが信頼済みか。
export interface McpClientContextOptions {
  readonly sanitizationConfig: EnvironmentSanitizationConfig;
  emitDiagnostic(
    severity: 'info' | 'warning' | 'error',
    message: string,
    error?: unknown,
    serverName?: string,
  ): void;
  isTrustedFolder(): boolean;
  /** MCP roots for this connection, resolved by its owner. */
  // （この接続の MCP roots。所有者が解決したもの）
  // 【補足】roots は「サーバーがアクセスしてよいディレクトリ」をクライアントからサーバーに伝える MCP の仕組み。
  getRoots?(): readonly string[];
  /** Subscribe to root changes; owners that do not track them may omit this. */
  // （roots の変更を購読する。変更を追跡しない所有者は省略してよい。戻り値は購読解除用の関数）
  onRootsChanged?(listener: () => void): Unsubscribe;
  /** Host-declared MCP client capabilities merged into the initialize handshake. */
  // （ホストが宣言する MCP クライアント機能。initialize ハンドシェイクの capabilities にマージされる）
  getMcpClientCapabilities?(): Record<string, unknown> | undefined;
}

/**
 * The MCP-side view of its host: sanitization, diagnostics, trust and roots.
 * Owned by the process pool and handed to MCP clients; it is the only surface
 * MCP reads.
 *
 * 日本語
 * MCP 側から見たホストの姿（サニタイズ設定・診断出力・信頼判定・roots）。
 * プロセスのプールが所有し MCP クライアントに渡される。MCP が読み取るのはこの面だけである。
 *
 * 【補足】メソッドは options の対応関数へ委譲するだけの薄いラッパー。`?.()` はオプショナルな関数が
 * 未定義なら呼ばずに undefined を返す書き方（オプショナルチェーン）。
 */
export class McpClientContext {
  readonly sanitizationConfig: EnvironmentSanitizationConfig;
  private readonly options: McpClientContextOptions;

  constructor(options: McpClientContextOptions) {
    this.options = options;
    this.sanitizationConfig = options.sanitizationConfig;
  }

  emitMcpDiagnostic(
    severity: 'info' | 'warning' | 'error',
    message: string,
    error?: unknown,
    serverName?: string,
  ): void {
    this.options.emitDiagnostic(severity, message, error, serverName);
  }

  isTrustedFolder(): boolean {
    return this.options.isTrustedFolder();
  }

  getRoots(): readonly string[] | undefined {
    return this.options.getRoots?.();
  }

  onRootsChanged(listener: () => void): Unsubscribe | undefined {
    return this.options.onRootsChanged?.(listener);
  }

  getMcpClientCapabilities(): Record<string, unknown> | undefined {
    return this.options.getMcpClientCapabilities?.();
  }
}
