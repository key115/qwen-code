/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { logger } from '../utils/logger.js';
import * as vscode from 'vscode';

/**
 * Readonly file system provider for temporary files
 * Uses custom URI scheme to create readonly documents in VS Code
 *
 * 日本語
 * 一時ファイル用の読み取り専用ファイルシステムプロバイダー。
 * 独自の URI スキーム（`qwen-readonly:`）を使って、VS Code 上に読み取り専用のドキュメントを作る。
 *
 * 【補足】このファイルの役割:
 * - ツール呼び出しの入力・出力（例: シェルコマンドの出力）をチャット UI からクリックしたとき、
 *   ディスクに実ファイルを書かずにエディタタブで表示するための仮想ファイルシステム。
 *   内容はメモリ上の Map にだけ保持される。
 * - packages/vscode-ide-companion/src/extension.ts の activate() で生成され、
 *   vscode.workspace.registerFileSystemProvider() で `isReadonly: true` として登録される。
 * - packages/vscode-ide-companion/src/webview/handlers/FileMessageHandler.ts が getInstance() で取得し、
 *   createUri() → setContent() → エディタで開く、という流れで使う。
 * - VS Code の FileSystemProvider インターフェース（Java のインターフェース実装と同じ考え方）を実装する。
 */
export class ReadonlyFileSystemProvider
  implements vscode.FileSystemProvider, vscode.Disposable
{
  private static readonly scheme = 'qwen-readonly';
  private static instance: ReadonlyFileSystemProvider | null = null;

  // 【補足】URI 文字列 → ファイル内容（バイト列）のメモリ内ストア。拡張の終了（dispose）で消える。
  private readonly files = new Map<string, Uint8Array>();
  private readonly emitter = new vscode.EventEmitter<
    vscode.FileChangeEvent[]
  >();
  private readonly disposables: vscode.Disposable[] = [];

  // 【補足】FileSystemProvider が公開すべき変更イベント。setContent() などで fire() すると、
  // 既に開いているエディタタブが新しい内容で再読み込みされる。
  readonly onDidChangeFile = this.emitter.event;

  constructor() {
    // Ensure only one instance exists
    // インスタンスが 1 つだけになるようにする（既にあれば警告を出して置き換える）
    if (ReadonlyFileSystemProvider.instance !== null) {
      logger.warn(
        '[ReadonlyFileSystemProvider] Instance already exists, replacing with new instance',
      );
    }
    this.disposables.push(this.emitter);
    // Register as global singleton
    // グローバルなシングルトンとして自身を登録する
    ReadonlyFileSystemProvider.instance = this;
  }

  static getScheme(): string {
    return ReadonlyFileSystemProvider.scheme;
  }

  /**
   * Get the global singleton instance
   * Returns null if not initialized yet
   *
   * 日本語
   * グローバルなシングルトンインスタンスを取得する。まだ初期化されていなければ null を返す。
   */
  static getInstance(): ReadonlyFileSystemProvider | null {
    return ReadonlyFileSystemProvider.instance;
  }

  /**
   * Create a URI for a readonly temporary file (static version)
   *
   * 日本語
   * 読み取り専用の一時ファイル用 URI を作る（static 版）。
   * 【補足】例: fileName='bash-output-call_abc' → `qwen-readonly:/bash-output-call_abc`（固定）。
   * それ以外の名前 → `qwen-readonly:/<fileName>-<タイムスタンプ>-<内容先頭のハッシュ8文字>`（毎回異なる）。
   */
  static createUri(fileName: string, content: string): vscode.Uri {
    // For tool-call related filenames, keep the URI stable so repeated clicks focus the same document.
    // Note: toolCallId can include underscores (e.g. "call_..."), so match everything after the prefix.
    // 日本語
    // ツール呼び出し関連のファイル名では URI を固定し、何度クリックしても同じドキュメントにフォーカスするようにする。
    // 注意: toolCallId にはアンダースコアが含まれ得る（例: "call_..."）ので、接頭辞より後ろはすべてマッチさせる。
    const isToolCallFile =
      /^(bash-input|bash-output|execute-input|execute-output)-.+$/.test(
        fileName,
      );

    if (isToolCallFile) {
      return vscode.Uri.from({
        scheme: ReadonlyFileSystemProvider.scheme,
        path: `/${fileName}`,
      });
    }

    // For other cases, keep the original approach with timestamp to avoid collisions.
    // それ以外は、衝突を避けるため従来どおりタイムスタンプ付きの URI にする。
    // 【補足】ハッシュといっても暗号学的ハッシュではなく、内容先頭 100 文字の base64url 文字列の先頭 8 文字。
    const timestamp = Date.now();
    const hash = Buffer.from(content.substring(0, 100)).toString('base64url');
    const uniqueId = `${timestamp}-${hash.substring(0, 8)}`;
    return vscode.Uri.from({
      scheme: ReadonlyFileSystemProvider.scheme,
      path: `/${fileName}-${uniqueId}`,
    });
  }

  /**
   * Create a URI for a readonly temporary file (instance method)
   *
   * 日本語
   * 読み取り専用の一時ファイル用 URI を作る（インスタンスメソッド版。中身は static 版への委譲）。
   */
  createUri(fileName: string, content: string): vscode.Uri {
    return ReadonlyFileSystemProvider.createUri(fileName, content);
  }

  /**
   * Set content for a URI
   *
   * 日本語
   * URI に対応する内容を設定する。
   * 【補足】既存なら Changed、新規なら Created イベントを発火し、開いているタブに反映させる。
   */
  setContent(uri: vscode.Uri, content: string): void {
    const buffer = Buffer.from(content, 'utf8');
    const key = uri.toString();
    const existed = this.files.has(key);
    this.files.set(key, buffer);
    this.emitter.fire([
      {
        type: existed
          ? vscode.FileChangeType.Changed
          : vscode.FileChangeType.Created,
        uri,
      },
    ]);
  }

  /**
   * Get content for a URI
   *
   * 日本語
   * URI に対応する内容を文字列で取得する（未登録なら undefined）。
   */
  getContent(uri: vscode.Uri): string | undefined {
    const buffer = this.files.get(uri.toString());
    return buffer ? Buffer.from(buffer).toString('utf8') : undefined;
  }

  // FileSystemProvider implementation
  // FileSystemProvider インターフェースの実装
  // 【補足】以下は VS Code 本体が、エディタでファイルを開く・保存するなどの操作時に呼び出すメソッド群。
  // TS では引数を使わない実装なら引数自体を省略して宣言できる（watch() や rename() など）。

  watch(): vscode.Disposable {
    // No watching needed for readonly files
    // 読み取り専用ファイルなので監視は不要
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    const buffer = this.files.get(uri.toString());
    if (!buffer) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    return {
      type: vscode.FileType.File,
      ctime: Date.now(),
      mtime: Date.now(),
      size: buffer.byteLength,
    };
  }

  readDirectory(): Array<[string, vscode.FileType]> {
    // Not needed for our use case
    // この用途ではディレクトリ一覧は不要
    return [];
  }

  createDirectory(): void {
    throw vscode.FileSystemError.NoPermissions('Readonly file system');
  }

  readFile(uri: vscode.Uri): Uint8Array {
    const buffer = this.files.get(uri.toString());
    if (!buffer) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    return buffer;
  }

  writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: { create: boolean; overwrite: boolean },
  ): void {
    // Check if file exists
    // ファイルが存在するか確認する
    const exists = this.files.has(uri.toString());

    // For readonly files, only allow creation, not modification
    // 読み取り専用ファイルなので、作成のみ許可し変更は許可しない
    // 【注意: 実装との差異】実際には options.overwrite が true なら既存ファイルの上書きも許可している。
    // ただし登録時に isReadonly: true を指定しているため、ユーザーがエディタから保存する経路は VS Code 側で塞がれる。
    if (exists && !options.overwrite) {
      throw vscode.FileSystemError.FileExists(uri);
    }
    if (!exists && !options.create) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }

    this.files.set(uri.toString(), content);
    this.emitter.fire([
      {
        type: exists
          ? vscode.FileChangeType.Changed
          : vscode.FileChangeType.Created,
        uri,
      },
    ]);
  }

  delete(uri: vscode.Uri): void {
    if (!this.files.has(uri.toString())) {
      throw vscode.FileSystemError.FileNotFound(uri);
    }
    this.files.delete(uri.toString());
    this.emitter.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
  }

  rename(): void {
    throw vscode.FileSystemError.NoPermissions('Readonly file system');
  }

  /**
   * Clear all cached files
   *
   * 日本語
   * キャッシュしているファイルをすべて消去する。
   */
  clear(): void {
    this.files.clear();
  }

  dispose(): void {
    this.clear();
    this.disposables.forEach((d) => d.dispose());
    // Clear global instance on dispose
    // 破棄時にグローバルインスタンスをクリアする（自分自身が登録されている場合のみ）
    if (ReadonlyFileSystemProvider.instance === this) {
      ReadonlyFileSystemProvider.instance = null;
    }
  }
}
