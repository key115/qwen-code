/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP 接続時に、ファイルの読み書きを IDE（ACP クライアント）経由で行う
// FileSystemService の実装。IDE 経由にすると、エディタで未保存の変更を含むバッファ内容を読めたり、
// 書き込みがエディタ側の差分表示・Undo 履歴に反映されたりする。
// acpServer.ts のセッション作成時に fileSystemServiceFactory として注入され、クライアントが
// fs 能力（clientCapabilities.fs）を宣言した場合だけ使われる。Core のツール（read_file / write_file / edit 等）は
// この差し替えを意識せず FileSystemService インターフェース越しに呼ぶ（Java の DI に近い設計）。
import {
  isWithinRoot,
  type FileSystemService,
  Storage,
} from '@qwen-code/core';
import type * as acp from '@agentclientprotocol/sdk';

/**
 * ACP client-based implementation of FileSystemService
 */
// ACP クライアントを利用する FileSystemService の実装。
export class AcpFileSystemService implements FileSystemService {
  private readonly configDir = Storage.getGlobalConfigDir();

  // 【補足】コンストラクタ引数に `private readonly` を付けると、同名のフィールド宣言と代入を TS が自動生成する
  // （パラメータプロパティ。Java ならフィールド宣言＋this.x = x を書く部分）。
  //   connection: ACP の JSON-RPC 接続（fs/read_text_file 等の要求をクライアントへ送る）
  //   sessionId: どの ACP セッションの要求かをクライアントに伝える ID
  //   capabilities: クライアントが対応している fs 操作（readTextFile / writeTextFile）
  //   fallback: OS のファイルシステムを直接使う標準実装（非対応時・範囲外パスで使う）
  //   getRuntimeRoot: 現在の作業ディレクトリ（プロジェクトルート）を返す関数。途中で変わり得るので値ではなく関数で受け取る
  constructor(
    private readonly connection: acp.AgentSideConnection,
    private readonly sessionId: string,
    private readonly capabilities: acp.FileSystemCapabilities,
    private readonly fallback: FileSystemService,
    private readonly getRuntimeRoot: () => string,
  ) {}

  // 【補足】fallback（ローカル FS 直接アクセス）を使うべきか判定する。
  // IDE が扱えるのはプロジェクトルート内のファイルだけなので、ルート外は fallback。
  // さらにルート内でも ~/.qwen 等のグローバル設定ディレクトリ配下は必ず fallback（下記コメント参照）。
  private shouldUseFallback(filePath: string): boolean {
    // Files inside the global CLI directory must always use the native file system,
    // even if the user runs the CLI directly from their home directory (which
    // would make the IDE's project root overlap with the global directory).
    // CLI のグローバルディレクトリ内のファイルには、常に OS のファイルシステムを使う。
    // ホームディレクトリから直接 CLI を起動し、
    // IDE のプロジェクトルートとグローバルディレクトリが重なる場合も同様。
    return (
      !isWithinRoot(filePath, this.getRuntimeRoot()) ||
      isWithinRoot(filePath, this.configDir)
    );
  }

  // 【補足】クライアントから返るエラーは IDE ごとに文言が異なるため、「ファイルが無い」系のメッセージを
  // Node.js 標準の `code: 'ENOENT'` 付きエラーに正規化する。Core のツールは err.code === 'ENOENT' で
  // 「新規ファイル」などを判定するため、これが無いと IDE 経由のときだけ挙動が変わってしまう。
  // 戻り値型 `never` は「必ず例外を投げて正常に戻らない」ことを表す（呼び出し側で return が不要になる）。
  private normalizeFileSystemError(err: unknown): never {
    const errorMessage = err instanceof Error ? err.message : String(err);
    if (
      errorMessage.includes('Resource not found') ||
      errorMessage.includes('ENOENT') ||
      errorMessage.includes('does not exist') ||
      errorMessage.includes('No such file')
    ) {
      const newErr = new Error(errorMessage) as NodeJS.ErrnoException;
      newErr.code = 'ENOENT';
      throw newErr;
    }
    throw err;
  }

  async readTextFile(filePath: string): Promise<string> {
    if (!this.capabilities.readTextFile || this.shouldUseFallback(filePath)) {
      return this.fallback.readTextFile(filePath);
    }

    try {
      const response = await this.connection.readTextFile({
        path: filePath,
        sessionId: this.sessionId,
      });

      // eslint-disable-next-line @typescript-eslint/no-unsafe-return
      return response.content;
    } catch (err: unknown) {
      this.normalizeFileSystemError(err);
    }
  }

  async writeTextFile(filePath: string, content: string): Promise<void> {
    if (!this.capabilities.writeTextFile || this.shouldUseFallback(filePath)) {
      return this.fallback.writeTextFile(filePath, content);
    }

    try {
      await this.connection.writeTextFile({
        path: filePath,
        content,
        sessionId: this.sessionId,
      });
    } catch (err: unknown) {
      this.normalizeFileSystemError(err);
    }
  }
}
