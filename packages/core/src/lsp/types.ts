/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LSP（Language Server Protocol）連携で使う型定義の集約先。
// 前半はツールや UI が扱う結果型（位置・範囲・シンボル・診断・コードアクション等）と、
// それらを提供する LspClient インターフェース。後半（「LSP Service Types」以降）は
// サーバープロセス管理用の内部型（LspServerConfig / LspServerHandle / JsonRpcMessage 等）。
// 主な利用箇所: packages/core/src/lsp/NativeLspClient.ts（LspClient の実装）、
// packages/core/src/lsp/lsp-server-manager.ts（サーバー起動・管理）、
// packages/core/src/tools/lsp.ts（Config.getLspClient() 経由でモデル向けツールから利用）。

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspLocationWithServer extends LspLocation {
  serverName?: string;
}

export interface LspSymbolInformation {
  name: string;
  kind?: string;
  location: LspLocation;
  containerName?: string;
  serverName?: string;
}

export interface LspReference extends LspLocationWithServer {
  readonly serverName?: string;
}

export interface LspDefinition extends LspLocationWithServer {
  readonly serverName?: string;
}

/**
 * Hover result containing documentation or type information.
 *
 * 日本語
 * ドキュメントや型情報を含むホバー結果です。
 */
export interface LspHoverResult {
  /** The hover content as a string (normalized from MarkupContent/MarkedString). （ホバーの内容を、MarkupContent または MarkedString から正規化した文字列です。） */
  contents: string;
  /** Optional range that the hover applies to. （ホバーが適用される任意の範囲です。） */
  range?: LspRange;
  /** The LSP server that provided this result. （この結果を提供した LSP サーバーです。） */
  serverName?: string;
}

/**
 * Call hierarchy item representing a function, method, or callable.
 *
 * 日本語
 * 関数、メソッド、または呼び出し可能なものを表す、呼び出し階層の項目です。
 */
export interface LspCallHierarchyItem {
  /** The name of this item. （この項目の名前です。） */
  name: string;
  /** The kind of this item (function, method, constructor, etc.) as readable string. （種類（関数、メソッド、コンストラクターなど）を示す読みやすい文字列です。） */
  kind?: string;
  /** The raw numeric SymbolKind from LSP, preserved for server communication. （サーバーとの通信のために保持する、LSP の未加工の数値の SymbolKind です。） */
  rawKind?: number;
  /** Additional details like signature or file path. （シグネチャやファイルパスなどの追加情報です。） */
  detail?: string;
  /** The URI of the document containing this item. （この項目が含まれる文書の URI です。） */
  uri: string;
  /** The full range of this item. （この項目全体の範囲です。） */
  range: LspRange;
  /** The range that should be selected when navigating to this item. （この項目へ移動したときに選択する範囲です。） */
  selectionRange: LspRange;
  /** Client-issued freshness token; echo unchanged, never send to the LSP server. （クライアントが発行する鮮度確認用のトークンです。そのまま返し、LSP サーバーには送らないでください。） */
  documentRevision?: string;
  /** Opaque data used by the server for subsequent calls. （サーバーが後続の呼び出しで使う、クライアントが中身を解釈しないデータです。） */
  data?: unknown;
  /** The LSP server that provided this item. （この項目を提供した LSP サーバーです。） */
  serverName?: string;
}

/**
 * Incoming call representing a function that calls the target.
 *
 * 日本語
 * 対象を呼び出す関数を表す、呼び出し元の情報です。
 */
export interface LspCallHierarchyIncomingCall {
  /** The caller item. （呼び出し元の項目です。） */
  from: LspCallHierarchyItem;
  /** The ranges where the call occurs within the caller. （呼び出し元の内部で呼び出しが発生する範囲です。） */
  fromRanges: LspRange[];
}

/**
 * Outgoing call representing a function called by the target.
 *
 * 日本語
 * 対象から呼び出される関数を表す、呼び出し先の情報です。
 */
export interface LspCallHierarchyOutgoingCall {
  /** The callee item. （呼び出し先の項目です。） */
  to: LspCallHierarchyItem;
  /** The ranges where the call occurs within the caller. （呼び出し元の内部で呼び出しが発生する範囲です。） */
  fromRanges: LspRange[];
}

/**
 * Diagnostic severity levels from LSP specification.
 *
 * 日本語
 * LSP の仕様に基づく診断の重要度です。
 */
export type LspDiagnosticSeverity =
  | 'error'
  | 'warning'
  | 'information'
  | 'hint';

/**
 * A diagnostic message from a language server.
 *
 * 日本語
 * 言語サーバーが返した診断メッセージです。
 */
export interface LspDiagnostic {
  /** The range at which the diagnostic applies. （診断情報が適用される範囲です。） */
  range: LspRange;
  /** The diagnostic's severity (error, warning, information, hint). （診断の重要度です。エラー、警告、情報、ヒントのいずれかです。） */
  severity?: LspDiagnosticSeverity;
  /** The diagnostic's code (string or number). （診断コードです。文字列または数値です。） */
  code?: string | number;
  /** A human-readable string describing the source (e.g., 'typescript'). （発生元を人が読める形で示す文字列です（'typescript' など）。） */
  source?: string;
  /** The diagnostic's message. （診断のメッセージです。） */
  message: string;
  /** Additional metadata about the diagnostic. （診断に関する追加のメタデータです。） */
  tags?: LspDiagnosticTag[];
  /** Related diagnostic information. （関連する診断情報です。） */
  relatedInformation?: LspDiagnosticRelatedInformation[];
  /** The LSP server that provided this diagnostic. （この診断を提供した LSP サーバーです。） */
  serverName?: string;
}

/**
 * Diagnostic tags from LSP specification.
 *
 * 日本語
 * LSP 仕様に基づく診断のタグです。
 */
export type LspDiagnosticTag = 'unnecessary' | 'deprecated';

/**
 * Related diagnostic information.
 *
 * 日本語
 * 関連する診断情報です。
 */
export interface LspDiagnosticRelatedInformation {
  /** The location of the related diagnostic. （関連する診断の位置です。） */
  location: LspLocation;
  /** The message of the related diagnostic. （関連する診断のメッセージです。） */
  message: string;
}

/**
 * A file's diagnostics grouped by URI.
 *
 * 日本語
 * ファイルの診断情報を URI ごとにまとめたものです。
 */
export interface LspFileDiagnostics {
  /** The document URI. （文書の URI です。） */
  uri: string;
  /** The diagnostics for this document. （この文書の診断情報です。） */
  diagnostics: LspDiagnostic[];
  /** The LSP server that provided these diagnostics. （これらの診断情報を提供した LSP サーバーです。） */
  serverName?: string;
}

/**
 * A code action represents a change that can be performed in code.
 *
 * 日本語
 * コードアクションは、コードに適用できる変更を表します。
 */
export interface LspCodeAction {
  /** A short, human-readable title for this code action. （このコードアクションを人が読める短いタイトルです。） */
  title: string;
  /** The kind of the code action (quickfix, refactor, etc.). （コードアクションの種類です（quickfix、refactor など）。） */
  kind?: LspCodeActionKind;
  /** The diagnostics that this code action resolves. （このコードアクションが解消する診断情報です。） */
  diagnostics?: LspDiagnostic[];
  /** Marks this as a preferred action. （このアクションが優先されることを示します。） */
  isPreferred?: boolean;
  /** The workspace edit this code action performs. （このコードアクションが行うワークスペース編集です。） */
  edit?: LspWorkspaceEdit;
  /** A command this code action executes. （このコードアクションが実行するコマンドです。） */
  command?: LspCommand;
  /** Opaque data used by the server for subsequent resolve calls. （サーバーが後続の resolve 呼び出しで使う、クライアントが解釈しないデータです。） */
  data?: unknown;
  /** The LSP server that provided this code action. （このコードアクションを提供した LSP サーバーです。） */
  serverName?: string;
}

/**
 * Code action kinds from LSP specification.
 *
 * 日本語
 * LSP 仕様に基づくコードアクションの種類です。
 */
export type LspCodeActionKind =
  | 'quickfix'
  | 'refactor'
  | 'refactor.extract'
  | 'refactor.inline'
  | 'refactor.rewrite'
  | 'source'
  | 'source.organizeImports'
  | 'source.fixAll'
  | string;

/**
 * A workspace edit represents changes to many resources managed in the workspace.
 *
 * 日本語
 * ワークスペース編集は、ワークスペースが管理する複数のリソースへの変更を表します。
 */
export interface LspWorkspaceEdit {
  /** Holds changes to existing documents. （既存の文書への変更を保持します。） */
  changes?: Record<string, LspTextEdit[]>;
  /** Versioned document changes (more precise control). （バージョンで管理する文書の変更です。より細かく制御できます。） */
  documentChanges?: LspTextDocumentEdit[];
}

/**
 * A text edit applicable to a document.
 *
 * 日本語
 * 文書に適用可能なテキスト編集です。
 */
export interface LspTextEdit {
  /** The range of the text document to be manipulated. （変更するテキスト文書内の範囲です。） */
  range: LspRange;
  /** The string to be inserted (empty string for delete). （挿入する文字列です。削除する場合は空文字列です。） */
  newText: string;
}

/**
 * Describes textual changes on a single text document.
 *
 * 日本語
 * 単独のテキスト文書への変更を示します。
 */
export interface LspTextDocumentEdit {
  /** The text document to change. （変更するテキスト文書です。） */
  textDocument: {
    uri: string;
    version?: number | null;
  };
  /** The edits to be applied. （適用する編集です。） */
  edits: LspTextEdit[];
}

/**
 * A command represents a reference to a command.
 *
 * 日本語
 * コマンドへの参照を表します。
 */
export interface LspCommand {
  /** Title of the command. （コマンドのタイトルです。） */
  title: string;
  /** The identifier of the actual command handler. （実際のコマンドハンドラーの識別子です。） */
  command: string;
  /** Arguments to the command handler. （コマンドハンドラーに渡す引数です。） */
  arguments?: unknown[];
}

/**
 * Context for code action requests.
 *
 * 日本語
 * コードアクションのリクエストに使うコンテキストです。
 */
export interface LspCodeActionContext {
  /** The diagnostics for which code actions are requested. （コードアクションを要求する対象の診断情報です。） */
  diagnostics: LspDiagnostic[];
  /** Requested kinds of code actions to return. （返すよう指定されたコードアクションの種類です。） */
  only?: LspCodeActionKind[];
  /** The reason why code actions were requested. （コードアクションを要求した理由です。） */
  triggerKind?: 'invoked' | 'automatic';
}

export interface LspServerStatusInfo {
  name: string;
  status: LspServerStatus;
  command?: string;
  languages: string[];
  error?: string;
}

export type LspServerSkipReason = 'server_trust_required';

export interface LspSkippedServer {
  name: string;
  reason: LspServerSkipReason;
}

export interface LspReconcileResult {
  added: string[];
  removed: string[];
  restarted: string[];
  unchanged: string[];
  failed: string[];
}

export interface LspServiceReinitializeResult {
  reconcile: LspReconcileResult;
  skipped: LspSkippedServer[];
}

// 【補足】LSP 機能の窓口となるインターフェース。Config が保持し（Config.getLspClient()）、
// 実装は NativeLspClient（NativeLspService への委譲アダプター）。`getServerStatus?()` のように
// `?` が付いたメソッドは実装が任意（オプショナルメソッド。Java のインターフェースの default メソッドとは違い、
// 呼び出し側は `client.stop?.()` のように存在確認してから呼ぶ）。
export interface LspClient {
  /**
   * Get the status of all configured LSP servers.
   *
   * 日本語
   * 設定済みのすべての LSP サーバーの状態を取得します。
   */
  getServerStatus?(): LspServerStatusInfo[];

  /**
   * Search for symbols across the workspace.
   *
   * 日本語
   * ワークスペース全体のシンボルを検索します。
   */
  workspaceSymbols(
    query: string,
    limit?: number,
  ): Promise<LspSymbolInformation[]>;

  /**
   * Get hover information (documentation, type info) for a symbol.
   *
   * 日本語
   * シンボルについてドキュメントや型情報などのホバー情報を取得します。
   */
  hover(
    location: LspLocation,
    serverName?: string,
  ): Promise<LspHoverResult | null>;

  /**
   * Get all symbols in a document.
   *
   * 日本語
   * 文書内のすべてのシンボルを取得します。
   */
  documentSymbols(
    uri: string,
    serverName?: string,
    limit?: number,
  ): Promise<LspSymbolInformation[]>;

  /**
   * Find where a symbol is defined.
   *
   * 日本語
   * シンボルが定義された位置を探します。
   */
  definitions(
    location: LspLocation,
    serverName?: string,
    limit?: number,
  ): Promise<LspDefinition[]>;

  /**
   * Find implementations of an interface or abstract method.
   *
   * 日本語
   * インターフェイスまたは抽象メソッドの実装を探します。
   */
  implementations(
    location: LspLocation,
    serverName?: string,
    limit?: number,
  ): Promise<LspDefinition[]>;

  /**
   * Find all references to a symbol.
   *
   * 日本語
   * シンボルへのすべての参照を探します。
   */
  references(
    location: LspLocation,
    serverName?: string,
    includeDeclaration?: boolean,
    limit?: number,
  ): Promise<LspReference[]>;

  /**
   * Prepare call hierarchy item at a position (functions/methods).
   *
   * 日本語
   * 指定位置の関数やメソッドについて、呼び出し階層の項目を準備します。
   */
  prepareCallHierarchy(
    location: LspLocation,
    serverName?: string,
    limit?: number,
  ): Promise<LspCallHierarchyItem[]>;

  /**
   * Find all functions/methods that call the given function.
   *
   * 日本語
   * 指定した関数を呼ぶすべての関数やメソッドを探します。
   */
  incomingCalls(
    item: LspCallHierarchyItem,
    serverName?: string,
    limit?: number,
  ): Promise<LspCallHierarchyIncomingCall[]>;

  /**
   * Find all functions/methods called by the given function.
   *
   * 日本語
   * 指定した関数が呼ぶすべての関数やメソッドを探します。
   */
  outgoingCalls(
    item: LspCallHierarchyItem,
    serverName?: string,
    limit?: number,
  ): Promise<LspCallHierarchyOutgoingCall[]>;

  /**
   * Get diagnostics for a specific document.
   *
   * 日本語
   * 指定した文書の診断情報を取得します。
   */
  diagnostics(uri: string, serverName?: string): Promise<LspDiagnostic[]>;

  /**
   * Get diagnostics for all open documents in the workspace.
   *
   * 日本語
   * ワークスペースで開いているすべての文書の診断情報を取得します。
   */
  workspaceDiagnostics(
    serverName?: string,
    limit?: number,
  ): Promise<LspFileDiagnostics[]>;

  /**
   * Get code actions available at a specific location.
   *
   * 日本語
   * 指定の位置で利用できるコードアクションを取得します。
   */
  codeActions(
    uri: string,
    range: LspRange,
    context: LspCodeActionContext,
    serverName?: string,
    limit?: number,
  ): Promise<LspCodeAction[]>;

  /**
   * Apply a workspace edit (from code action or other sources).
   *
   * 日本語
   * コードアクションその他の取得元から得たワークスペース編集を適用します。
   */
  applyWorkspaceEdit(
    edit: LspWorkspaceEdit,
    serverName?: string,
  ): Promise<boolean>;

  /**
   * Get a point-in-time snapshot of LSP server connection status.
   *
   * 日本語
   * その時点の LSP サーバーの接続状態のスナップショットを取得します。
   */
  getStatusSnapshot?(): LspStatusSnapshot;

  /**
   * Re-read LSP configuration and reconcile live server connections.
   *
   * 日本語
   * LSP の設定を読み直し、稼働中のサーバー接続を設定に揃えます。
   */
  reinitialize?(): Promise<LspServiceReinitializeResult>;

  /**
   * Stop every language server this client fronts. Called from
   * ``Config.shutdown()``; without it the server subprocesses outlive the
   * session's Config and leak until the host process exits (#14751).
   *
   * 日本語
   * このクライアントが管理するすべての言語サーバーを停止します。``Config.shutdown()`` から呼び出します。これがなければサーバーの子プロセスがセッションの Config より長く残り、ホストプロセス終了まで解放されません（#14751）。
   */
  stop?(): Promise<void>;
}

// ============================================================================
// LSP Service Types (migrated from cli)
// ============================================================================
//
// 日本語
// CLI から移した LSP サービスの型

import type { ChildProcess } from 'node:child_process';

/**
 * LSP server initialization options passed during the initialize request.
 *
 * 日本語
 * initialize リクエストで渡す LSP サーバーの初期化オプションです。
 */
export interface LspInitializationOptions {
  [key: string]: unknown;
}

/**
 * Socket connection options for TCP or Unix socket transport.
 *
 * 日本語
 * TCP または Unix ソケットを使う場合の、接続オプションです。
 */
export interface LspSocketOptions {
  /** Host address for TCP connections （TCP 接続のホストアドレス） */
  host?: string;
  /** Port number for TCP connections （TCP 接続のポート番号） */
  port?: number;
  /** Path for Unix socket connections （Unix ソケット接続のパス） */
  path?: string;
}

/**
 * Configuration for an LSP server instance.
 *
 * 日本語
 * LSP サーバーのインスタンスの設定です。
 */
// 【補足】サーバー 1 つ分の設定。packages/core/src/lsp/LspConfigLoader.ts が設定ファイルや拡張機能から
// 読み込んで作る。フィールドを追加したら configHash.ts の lspServerConfigHash() への追加も必要
// （satisfies による網羅性チェックでコンパイルエラーになる）。
export interface LspServerConfig {
  /** Revision of the managed package supplying this language server. （この言語サーバーを提供する管理対象パッケージのリビジョンです。） */
  extensionArtifactRevision?: string;
  /** Set by the loader, never from configuration JSON. （ローダーが設定します。設定 JSON からは読み取りません。） */
  source?: 'workspace' | 'extension';
  /** Unique name identifier for the server （サーバー固有の名前です。） */
  name: string;
  /** List of languages this server handles （このサーバーが処理する言語の一覧です。） */
  languages: string[];
  /** Command to start the server (required for stdio transport) （サーバーを起動するコマンドです。標準入出力で接続する場合は必須です。） */
  command?: string;
  /** Command line arguments （コマンドライン引数） */
  args?: string[];
  /** Transport type: stdio, tcp, or socket （通信方式です。stdio、tcp、socket のいずれかです。） */
  transport: 'stdio' | 'tcp' | 'socket';
  /** Environment variables for the server process （サーバープロセスの環境変数） */
  env?: Record<string, string>;
  /** LSP initialization options （LSP の初期化オプション） */
  initializationOptions?: LspInitializationOptions;
  /** Server-specific settings （サーバー固有の設定） */
  settings?: Record<string, unknown>;
  /** Custom file extension to language mappings （ファイル拡張子と言語の独自の対応付け） */
  extensionToLanguage?: Record<string, string>;
  /** Root URI for the workspace （ワークスペースのルート URI） */
  rootUri: string;
  /** Workspace folder path （ワークスペースフォルダーのパス） */
  workspaceFolder?: string;
  /** Startup timeout in milliseconds （起動時のタイムアウト（ミリ秒）） */
  startupTimeout?: number;
  /** Shutdown timeout in milliseconds （シャットダウンのタイムアウト（ミリ秒）） */
  shutdownTimeout?: number;
  /** Whether to restart on crash （異常終了時に再起動するかどうか） */
  restartOnCrash?: boolean;
  /** Maximum number of restart attempts （再起動を試みる最大回数） */
  maxRestarts?: number;
  /** Whether trusted workspace is required （信頼済みのワークスペースが必要かどうか） */
  trustRequired?: boolean;
  /** Socket connection options （ソケット接続のオプション） */
  socket?: LspSocketOptions;
}

/**
 * JSON-RPC message format for LSP communication.
 *
 * 日本語
 * LSP の通信に使う JSON-RPC メッセージの形式です。
 */
// 【補足】リクエスト（id + method）、応答（id + result/error）、通知（method のみ）を
// 1 つの型で表す緩い形。どれかの判定は LspConnectionFactory.ts の routeMessage() が行う。
export interface JsonRpcMessage {
  jsonrpc: string;
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

/**
 * Interface for LSP JSON-RPC connection.
 *
 * 日本語
 * LSP の JSON-RPC 接続のインターフェイスです。
 */
export interface LspConnectionInterface {
  /** Start listening on a readable stream （読み取り可能なストリームの待ち受けを始めます。） */
  listen: (readable: NodeJS.ReadableStream) => void;
  /** Send a message to the server （サーバーにメッセージを送ります。） */
  send: (message: JsonRpcMessage) => void;
  /** Register a notification handler （通知ハンドラーを登録します。） */
  onNotification: (handler: (notification: JsonRpcMessage) => void) => void;
  /** Register a request handler （リクエストハンドラーを登録します。） */
  onRequest: (handler: (request: JsonRpcMessage) => Promise<unknown>) => void;
  /** Send a request and wait for response （リクエストを送って応答を待ちます。） */
  request: (method: string, params: unknown) => Promise<unknown>;
  /** Send initialize request （initialize リクエストを送ります。） */
  initialize: (params: unknown) => Promise<unknown>;
  /** Send shutdown request （shutdown リクエストを送ります。） */
  shutdown: () => Promise<void>;
  /** End the connection （接続を終了します。） */
  end: () => void;
}

/**
 * Status of an LSP server instance.
 *
 * 日本語
 * LSP サーバーのインスタンスの状態です。
 */
// 【補足】基本の状態遷移: NOT_STARTED → IN_PROGRESS（起動中）→ READY（初期化完了）または FAILED。
// lsp-server-manager.ts では、起動前の検査で失敗すると直接 FAILED に、停止すると NOT_STARTED に戻る。
export type LspServerStatus =
  | 'NOT_STARTED'
  | 'IN_PROGRESS'
  | 'READY'
  | 'FAILED';

/**
 * Detailed status for one configured LSP server.
 *
 * 日本語
 * 設定済みのサーバー1つについての詳細な状態です。
 */
export interface LspServerStatusDetail {
  /** Server name （サーバー名） */
  name: string;
  /** Current server status （現在のサーバーの状態） */
  status: LspServerStatus;
  /** Languages handled by this server （このサーバーが扱う言語） */
  languages: string[];
  /** Transport used to connect to the server （サーバーへの接続に使う通信方式） */
  transport: LspServerConfig['transport'];
  /** Command used to start the server, when applicable （サーバーの起動に使ったコマンド（該当する場合）） */
  command?: string;
  /** Command arguments, when applicable （コマンドの引数（該当する場合）） */
  args?: string[];
  /** Root URI used during initialization （初期化時に使ったルート URI） */
  rootUri?: string;
  /** Workspace folder used during initialization （初期化時に使ったワークスペースフォルダー） */
  workspaceFolder?: string;
  /** Process id for stdio servers, when available （標準入出力で接続するサーバーのプロセス ID（取得できる場合）） */
  pid?: number;
  /** Whether the server has completed warm-up （サーバーの準備が完了しているかどうか） */
  warmedUp?: boolean;
  /** Number of restart attempts already used （すでに試行した再起動の回数） */
  restartAttempts?: number;
  /** Last error message, when failed （失敗時の最後のエラーメッセージ） */
  error?: string;
  /** Recent stderr output from the server process, when available （サーバープロセスの直近の標準エラー出力（取得できる場合）） */
  stderrTail?: string;
  /** Exit code from the server process, when available （サーバープロセスの終了コード（取得できる場合）） */
  exitCode?: number | null;
  /** Exit signal from the server process, when available （サーバープロセスの終了シグナル（取得できる場合）） */
  exitSignal?: string | null;
}

/**
 * Point-in-time LSP connection status exposed to UI and debug logs.
 *
 * 日本語
 * UI とデバッグログに公開する、その時点の LSP 接続の状態です。
 */
export interface LspStatusSnapshot {
  /** Whether LSP is enabled for this Config （この Config で LSP が有効かどうか） */
  enabled: boolean;
  /** Number of configured servers （設定済みのサーバーの数） */
  configuredServers: number;
  /** Number of ready servers （準備済みのサーバーの数） */
  readyServers: number;
  /** Number of failed servers （失敗したサーバーの数） */
  failedServers: number;
  /** Number of servers currently starting （現在起動中のサーバーの数） */
  inProgressServers: number;
  /** Number of servers not started yet （まだ起動していないサーバーの数） */
  notStartedServers: number;
  /** Detailed per-server status （サーバーごとの詳細な状態） */
  servers: LspServerStatusDetail[];
  /** Initialization error captured before client creation （クライアントの作成前に発生した初期化エラー） */
  initializationError?: string;
  /** Status could not be read from the active LSP client （稼働中の LSP クライアントから状態を読み取れませんでした。） */
  statusUnavailable?: boolean;
}

/**
 * Process-level diagnostics captured from a spawned LSP server.
 *
 * 日本語
 * 起動した LSP サーバーから収集した、プロセス単位の診断情報です。
 */
export interface LspProcessDiagnostics {
  /** Recent stderr output from the server process （サーバープロセスの直近の標準エラー出力） */
  stderrTail: string;
  /** Exit code from the server process, when available （サーバープロセスの終了コード（取得できる場合）） */
  exitCode?: number | null;
  /** Exit signal from the server process, when available （サーバープロセスの終了シグナル（取得できる場合）） */
  exitSignal?: string | null;
}

// 【補足】LSP 仕様の textDocumentSync 能力。数値は TextDocumentSyncKind で、
// 0 = None（同期しない）、1 = Full（変更のたびに全文送信）、2 = Incremental（差分送信）。
// サーバーは数値だけ、またはオブジェクト形式のどちらでも宣言できるので、ユニオン型で両方を受ける。
export type LspTextDocumentSync =
  | 0
  | 1
  | 2
  | { openClose?: boolean; change?: 0 | 1 | 2 };

/**
 * Normalize the textDocumentSync capability into the two facts the document
 * synchronizer needs. Single source of truth shared by the service (deciding
 * whether to send) and the manager (deciding whether a warmup latched), so the
 * two coupled decisions cannot drift apart.
 *
 * 日本語
 * textDocumentSync の能力宣言を、文書の同期で必要な2つの情報に正規化します。送信するかを決めるサービスと、ウォームアップが完了扱い（latch）になったかを決めるマネージャーで同じ情報を使い、関連する2つの判定が食い違わないようにします。
 */
// 【補足】数値形式なら change はその値、openClose は 0 以外なら true。オブジェクト形式なら
// 各フィールドを読み、無ければ 0 / false とする。呼び出し元: native-lsp-service.ts と lsp-server-manager.ts。
export function resolveTextDocumentSync(
  sync: LspTextDocumentSync | undefined,
): { change: 0 | 1 | 2; openClose: boolean } {
  const change = typeof sync === 'number' ? sync : (sync?.change ?? 0);
  const openClose =
    typeof sync === 'number' ? sync !== 0 : (sync?.openClose ?? false);
  return { change, openClose };
}

/**
 * Handle for managing an LSP server instance.
 *
 * 日本語
 * LSP サーバーのインスタンスを管理するハンドルです。
 */
// 【補足】lsp-server-manager.ts がサーバー名ごとに 1 つ保持する、実行時の状態オブジェクト
// （設定・状態・接続・プロセス・再起動回数・起動中の Promise など）。
export interface LspServerHandle {
  /** Server configuration （サーバーの設定） */
  config: LspServerConfig;
  /** Current status （現在の状態） */
  status: LspServerStatus;
  /** Active connection to the server （サーバーへの有効な接続） */
  connection?: LspConnectionInterface;
  /** Synchronization capability from this connection's initialize response. （この接続の initialize 応答から得た同期機能） */
  textDocumentSync?: LspTextDocumentSync;
  /** Server process (for stdio transport) （サーバーのプロセス（標準入出力で接続する場合）） */
  process?: ChildProcess;
  /** Error that caused failure （失敗の原因となったエラー） */
  error?: Error;
  /** Whether TypeScript server has been warmed up （TypeScript のサーバーの準備が完了したかどうか） */
  warmedUp?: boolean;
  /** Whether stop was explicitly requested （明示的に停止を要求したかどうか） */
  stopRequested?: boolean;
  /** Number of restart attempts （再起動の試行回数） */
  restartAttempts?: number;
  /** Process-level diagnostics from the server （サーバーのプロセス単位の診断情報） */
  processDiagnostics?: LspProcessDiagnostics;
  /** Lock to prevent concurrent startup attempts （起動が同時に行われるのを防ぐロック） */
  startingPromise?: Promise<void>;
  /** Cancels an in-flight startup attempt （進行中の起動を取り消します。） */
  startupAbortController?: AbortController;
  /** Whether the owned process exited unexpectedly during the current startup （現在の起動中に、所有するプロセスが予期せず終了したかどうか） */
  processExitedUnexpectedly?: boolean;
}

/**
 * Options for NativeLspService constructor.
 *
 * 日本語
 * NativeLspService コンストラクターのオプションです。
 */
export interface NativeLspServiceOptions {
  /** Whether to require trusted workspace （信頼済みのワークスペースを必須にするかどうか） */
  requireTrustedWorkspace?: boolean;
  /** Override workspace root path （ワークスペースルートのパスを上書きします。） */
  workspaceRoot?: string;
}

/**
 * Result from creating an LSP connection.
 *
 * 日本語
 * LSP 接続を作成した結果です。
 */
// 【補足】lsp-server-manager.ts 内で接続処理の結果として使われる型。
export interface LspConnectionResult {
  /** The JSON-RPC connection （JSON-RPC の接続） */
  connection: LspConnectionInterface;
  /** Server process (for stdio transport) （サーバーのプロセス（標準入出力で接続する場合）） */
  process?: ChildProcess;
  /** Process-level diagnostics from the server （サーバーのプロセス単位の診断情報） */
  processDiagnostics?: LspProcessDiagnostics;
  /** Shutdown the connection gracefully （接続を正常にシャットダウンします。） */
  shutdown: () => Promise<void>;
  /** Force exit the connection （接続を強制終了します。） */
  exit: () => void;
  /** Send initialize request （initialize リクエストを送ります。） */
  initialize: (params: unknown) => Promise<unknown>;
}
