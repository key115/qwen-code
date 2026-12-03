/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: node_repl ランタイム（Node.js の REPL カーネルを子プロセスで動かす MCP ツール）の
// ホスト側ポリシーを定義する。実際に判断しているのは「node_repl_add_node_module_dir で追加される
// node_modules ディレクトリのパス検証と正規化（canonicalize）」だけである。
// - packages/node-repl/src/mcp-server.ts で NodeReplSecurityPolicy.default() が生成され、
// - packages/node-repl/src/kernel-manager.ts の addModuleRoot() から validateModuleRoot() が呼ばれる。
// 関連テスト: packages/node-repl/src/security-policy.test.ts
import fs from 'node:fs';
import path from 'node:path';

// 【補足】まだ存在しないパスを正規化する補助関数。
// 1. パス全体に realpathSync（シンボリックリンク解決）を試す。
// 2. ENOENT（存在しない）なら末尾の要素を missingSegments に退避し、親ディレクトリで再試行する。
// 3. 存在する最も深い祖先を実パスに解決し、退避した要素を後ろに連結して返す。
// 例: /a/link/new/node_modules で /a/link→/real/x なら /real/x/new/node_modules を返す。
// ルートまで遡っても解決できない場合や ENOENT 以外のエラーはそのまま再スローする。
function canonicalizeFuturePath(filePath: string): string {
  let existingPrefix = filePath;
  const missingSegments: string[] = [];
  while (true) {
    try {
      return path.join(fs.realpathSync(existingPrefix), ...missingSegments);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(existingPrefix);
      if (parent === existingPrefix) throw error;
      missingSegments.unshift(path.basename(existingPrefix));
      existingPrefix = parent;
    }
  }
}

/**
 * Host-side policy for the node_repl runtime.
 *
 * This runtime deliberately has NO trusted-package / capability layer — imported
 * packages and builtins run with ordinary Node.js authority. The only decision
 * made here is validating and canonicalizing module-root directories supplied
 * via node_repl_add_node_module_dir, which merely widen the bare-package
 * resolution search path.
 *
 * 日本語
 * node_repl ランタイム用のホスト側ポリシー。
 *
 * このランタイムは意図的に「信頼済みパッケージ／ケイパビリティ（capability）」の層を持たない。
 * import されたパッケージや組み込みモジュールは通常の Node.js 権限で実行される。
 * ここで行う唯一の判断は、node_repl_add_node_module_dir で渡されたモジュールルート
 * ディレクトリの検証と正規化であり、それらは単に bare パッケージ名（'lodash' のような
 * 相対パスでない指定子）の解決探索パスを広げるだけである。
 * 【補足】つまりサンドボックス的な防御ではなく、入力値の妥当性チェックに過ぎない点に注意。
 */
export class NodeReplSecurityPolicy {
  // 【補足】既定ポリシーを返すファクトリ（Java の static factory method と同じ）。設定項目は現状ない。
  static default(): NodeReplSecurityPolicy {
    return new NodeReplSecurityPolicy();
  }

  /**
   * Validate a module root path supplied via node_repl_add_node_module_dir.
   * Existing roots are canonicalized; a not-yet-created node_modules path is
   * retained so package installation can happen after registration.
   *
   * 日本語
   * node_repl_add_node_module_dir で渡されたモジュールルートのパスを検証する。
   * 既存のルートは正規化（実パス化）される。まだ作成されていない node_modules パスは
   * そのまま保持され、登録後にパッケージのインストールを行えるようにする。
   * 【補足】検証内容: 非空文字列であること → 絶対パスであること → 末尾が node_modules であること
   * → 実在するならディレクトリであること。戻り値の正規化済みパスは kernel-manager.ts 側で
   * 重複登録の判定（canonicalPath の比較）や TOCTOU 対策の再検証に使われる。
   */
  validateModuleRoot(rawPath: string): string {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      throw new Error('path must be a non-empty string');
    }
    if (!path.isAbsolute(rawPath)) {
      throw new Error(`path must be absolute, got: ${rawPath}`);
    }
    const normalized = path.resolve(rawPath);
    if (path.basename(normalized).toLowerCase() !== 'node_modules') {
      throw new Error(
        `path must identify a node_modules directory: ${rawPath}`,
      );
    }
    let real: string;
    try {
      real = fs.realpathSync(normalized);
    } catch (error) {
      // 【補足】存在しない場合は「将来作成されるパス」として祖先だけ実パス化して受け入れる。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return canonicalizeFuturePath(normalized);
      }
      throw new Error(`cannot resolve directory: ${rawPath}`);
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(real);
    } catch {
      throw new Error(`directory does not exist: ${rawPath}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`path is not a directory: ${rawPath}`);
    }
    return real;
  }
}
