/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * NativeLspClient is an adapter that implements the LspClient interface
 * by delegating all calls to NativeLspService.
 *
 * This class bridges the gap between the generic LspClient interface (defined in core)
 * and the NativeLspService implementation.
 *
 * 日本語
 * NativeLspClient は、すべての呼び出しを NativeLspService に委ねることで LspClient インターフェイスを実装するアダプターです。
 * コアで定義する汎用の LspClient インターフェイスと、NativeLspService の実装をつなぎます。
 */

import type {
  LspCallHierarchyIncomingCall,
  LspCallHierarchyItem,
  LspCallHierarchyOutgoingCall,
  LspClient,
  LspCodeAction,
  LspCodeActionContext,
  LspDefinition,
  LspDiagnostic,
  LspFileDiagnostics,
  LspHoverResult,
  LspLocation,
  LspRange,
  LspReference,
  LspStatusSnapshot,
  LspSymbolInformation,
  LspWorkspaceEdit,
  LspServerStatusInfo,
  LspServiceReinitializeResult,
} from './types.js';

import type { NativeLspService } from './native-lsp-service.js';

function getErrorMessage(error: unknown): string | undefined {
  if (error === undefined || error === null) {
    return undefined;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Adapter class that implements LspClient by delegating to NativeLspService.
 *
 *
 * 日本語
 * NativeLspService に処理を委ねて LspClient を実装するアダプタークラスです。上の例のように、サービスを起動してからクライアントを作り、設定に登録します。
 * @example
 * ```typescript
 * const lspService = new NativeLspService(config, workspaceContext, ...);
 * await lspService.start();
 * const lspClient = new NativeLspClient(lspService);
 * config.setLspClient(lspClient);
 * ```
 */
export class NativeLspClient implements LspClient {
  /**
   * Creates a new NativeLspClient instance.
   *
   *
   * 日本語
   * NativeLspClient のインスタンスを作成します。
   * @param service - The NativeLspService instance to delegate calls to
   *
   * 呼び出しを委ねる NativeLspService のインスタンス
   */
  constructor(private readonly service: NativeLspService) {}

  /**
   * Get the status of all configured LSP servers.
   *
   * 日本語
   * 設定済みのすべての LSP サーバーの状態を取得します。
   */
  getServerStatus(): LspServerStatusInfo[] {
    const handles = this.service.getServerHandles();
    const result: LspServerStatusInfo[] = [];

    for (const [name, handle] of handles) {
      const error = getErrorMessage(handle.error);
      result.push({
        name,
        status: handle.status,
        command: handle.config.command,
        languages: handle.config.languages ?? [],
        ...(error !== undefined ? { error } : {}),
      });
    }

    return result;
  }

  reinitialize(): Promise<LspServiceReinitializeResult> {
    return this.service.reinitialize();
  }

  stop(): Promise<void> {
    return this.service.stop();
  }

  /**
   * Search for symbols across the workspace.
   *
   *
   * 日本語
   * ワークスペース全体のシンボルを検索します。
   * @param query - The search query string
   *
   * 検索クエリの文字列
   * @param limit - Maximum number of results to return
   *
   * 返す結果の最大件数
   * @returns Promise resolving to array of symbol information
   *
   * シンボル情報の配列に解決する Promise
   */
  workspaceSymbols(
    query: string,
    limit?: number,
  ): Promise<LspSymbolInformation[]> {
    return this.service.workspaceSymbols(query, limit);
  }

  /**
   * Find where a symbol is defined.
   *
   *
   * 日本語
   * シンボルが定義されている位置を探します。
   * @param location - The source location to find definitions for
   *
   * 定義を探す対象のソース上の位置
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param limit - Maximum number of results to return
   *
   * 返す結果の最大件数
   * @returns Promise resolving to array of definition locations
   *
   * 定義の位置の配列に解決する Promise
   */
  definitions(
    location: LspLocation,
    serverName?: string,
    limit?: number,
  ): Promise<LspDefinition[]> {
    return this.service.definitions(location, serverName, limit);
  }

  /**
   * Find all references to a symbol.
   *
   *
   * 日本語
   * シンボルへのすべての参照を探します。
   * @param location - The source location to find references for
   *
   * 参照を探す対象のソース上の位置
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param includeDeclaration - Whether to include the declaration in results
   *
   * 宣言を結果に含めるかどうか
   * @param limit - Maximum number of results to return
   *
   * 返す結果の最大件数
   * @returns Promise resolving to array of reference locations
   *
   * 参照の位置の配列に解決する Promise
   */
  references(
    location: LspLocation,
    serverName?: string,
    includeDeclaration?: boolean,
    limit?: number,
  ): Promise<LspReference[]> {
    return this.service.references(
      location,
      serverName,
      includeDeclaration,
      limit,
    );
  }

  /**
   * Get hover information (documentation, type info) for a symbol.
   *
   *
   * 日本語
   * シンボルについて、ドキュメントや型情報などのホバー情報を取得します。
   * @param location - The source location to get hover info for
   *
   * ホバー情報を取得するソース上の位置
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @returns Promise resolving to hover result or null if not available
   *
   * ホバー結果に解決する Promise。利用できなければ null
   */
  hover(
    location: LspLocation,
    serverName?: string,
  ): Promise<LspHoverResult | null> {
    return this.service.hover(location, serverName);
  }

  /**
   * Get all symbols in a document.
   *
   *
   * 日本語
   * 文書内のすべてのシンボルを取得します。
   * @param uri - The document URI to get symbols for
   *
   * シンボルを取得する文書の URI
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param limit - Maximum number of results to return
   *
   * 返す結果の最大件数
   * @returns Promise resolving to array of symbol information
   *
   * シンボル情報の配列に解決する Promise
   */
  documentSymbols(
    uri: string,
    serverName?: string,
    limit?: number,
  ): Promise<LspSymbolInformation[]> {
    return this.service.documentSymbols(uri, serverName, limit);
  }

  /**
   * Find implementations of an interface or abstract method.
   *
   *
   * 日本語
   * インターフェイスまたは抽象メソッドの実装を探します。
   * @param location - The source location to find implementations for
   *
   * 実装を探す対象のソース上の位置
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param limit - Maximum number of results to return
   *
   * 返す結果の最大件数
   * @returns Promise resolving to array of implementation locations
   *
   * 実装の位置の配列に解決する Promise
   */
  implementations(
    location: LspLocation,
    serverName?: string,
    limit?: number,
  ): Promise<LspDefinition[]> {
    return this.service.implementations(location, serverName, limit);
  }

  /**
   * Prepare call hierarchy item at a position (functions/methods).
   *
   *
   * 日本語
   * 指定位置の関数やメソッドについて、呼び出し階層の項目を準備します。
   * @param location - The source location to prepare call hierarchy for
   *
   * 呼び出し階層を準備する対象のソース上の位置
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param limit - Maximum number of results to return
   *
   * 返す結果の最大件数
   * @returns Promise resolving to array of call hierarchy items
   *
   * 呼び出し階層の項目の配列に解決する Promise
   */
  prepareCallHierarchy(
    location: LspLocation,
    serverName?: string,
    limit?: number,
  ): Promise<LspCallHierarchyItem[]> {
    return this.service.prepareCallHierarchy(location, serverName, limit);
  }

  /**
   * Find all functions/methods that call the given function.
   *
   *
   * 日本語
   * 指定した関数を呼ぶすべての関数やメソッドを探します。
   * @param item - The call hierarchy item to find callers for
   *
   * 呼び出し元を調べる呼び出し階層の項目
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param limit - Maximum number of results to return
   *
   * 返す結果の最大件数
   * @returns Promise resolving to array of incoming calls
   *
   * 呼び出し元の配列に解決する Promise
   */
  incomingCalls(
    item: LspCallHierarchyItem,
    serverName?: string,
    limit?: number,
  ): Promise<LspCallHierarchyIncomingCall[]> {
    return this.service.incomingCalls(item, serverName, limit);
  }

  /**
   * Find all functions/methods called by the given function.
   *
   *
   * 日本語
   * 指定した関数が呼ぶすべての関数やメソッドを探します。
   * @param item - The call hierarchy item to find callees for
   *
   * 呼び出し先を調べる呼び出し階層の項目
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param limit - Maximum number of results to return
   *
   * 返す結果の最大件数
   * @returns Promise resolving to array of outgoing calls
   *
   * 呼び出し先の配列に解決する Promise
   */
  outgoingCalls(
    item: LspCallHierarchyItem,
    serverName?: string,
    limit?: number,
  ): Promise<LspCallHierarchyOutgoingCall[]> {
    return this.service.outgoingCalls(item, serverName, limit);
  }

  /**
   * Get diagnostics for a specific document.
   *
   *
   * 日本語
   * 指定した文書の診断情報を取得します。
   * @param uri - The document URI to get diagnostics for
   *
   * 診断情報を取得する文書の URI
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @returns Promise resolving to array of diagnostics
   *
   * 診断情報の配列に解決する Promise
   */
  diagnostics(uri: string, serverName?: string): Promise<LspDiagnostic[]> {
    return this.service.diagnostics(uri, serverName);
  }

  /**
   * Get diagnostics for all open documents in the workspace.
   *
   *
   * 日本語
   * ワークスペースで開いているすべての文書の診断情報を取得します。
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param limit - Maximum number of file diagnostics to return
   *
   * 返すファイル診断情報の最大件数
   * @returns Promise resolving to array of file diagnostics
   *
   * ファイル診断情報の配列に解決する Promise
   */
  workspaceDiagnostics(
    serverName?: string,
    limit?: number,
  ): Promise<LspFileDiagnostics[]> {
    return this.service.workspaceDiagnostics(serverName, limit);
  }

  /**
   * Get code actions available at a specific location.
   *
   *
   * 日本語
   * 指定の位置で利用できるコードアクションを取得します。
   * @param uri - The document URI
   *
   * 文書の URI
   * @param range - The range to get code actions for
   *
   * コードアクションを取得する範囲
   * @param context - The code action context including diagnostics
   *
   * 診断情報を含むコードアクションのコンテキスト
   * @param serverName - Optional specific LSP server to query
   *
   * 問い合わせる特定の LSP サーバー（任意）
   * @param limit - Maximum number of code actions to return
   *
   * 返すコードアクションの最大件数
   * @returns Promise resolving to array of code actions
   *
   * コードアクションの配列に解決する Promise
   */
  codeActions(
    uri: string,
    range: LspRange,
    context: LspCodeActionContext,
    serverName?: string,
    limit?: number,
  ): Promise<LspCodeAction[]> {
    return this.service.codeActions(uri, range, context, serverName, limit);
  }

  /**
   * Apply a workspace edit (from code action or other sources).
   *
   *
   * 日本語
   * コードアクションその他の取得元から得た、ワークスペース編集を適用します。
   * @param edit - The workspace edit to apply
   *
   * 適用するワークスペース編集
   * @param serverName - Optional specific LSP server context
   *
   * 特定の LSP サーバーのコンテキスト（任意）
   * @returns Promise resolving to true if edit was applied successfully
   *
   * 編集の適用に成功すると true に解決する Promise
   */
  applyWorkspaceEdit(
    edit: LspWorkspaceEdit,
    serverName?: string,
  ): Promise<boolean> {
    return this.service.applyWorkspaceEdit(edit, serverName);
  }

  /**
   * Get a point-in-time status snapshot for UI and debug logging.
   *
   * 日本語
   * UI とデバッグログに使う、その時点の状態のスナップショットを取得します。
   */
  getStatusSnapshot(): LspStatusSnapshot {
    return this.service.getStatusSnapshot();
  }
}
