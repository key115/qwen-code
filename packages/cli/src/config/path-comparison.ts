/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: パスの包含・同一判定を行うユーティリティ。シンボリックリンクを解決した実体パスと、
// 文字列として解決しただけのパスの両方で比較する。
// 主な呼び出し元: packages/cli/src/config/trustedFolders.ts（フォルダー信頼判定）、
// packages/cli/src/config/daemon-trust-policy.ts、packages/cli/src/config/environment.ts、
// packages/cli/src/config/trust-precedence.ts。信頼判定に使うため、すり抜けが起きないよう慎重に比較している。
import * as fs from 'node:fs';
import * as path from 'node:path';

// 【補足】childPath が parentPath 自身またはその配下かを判定する。
// path.relative() の結果が '' なら同じパス、'..' や '../' で始まれば外側、絶対パスなら
// 別ドライブ（Windows）なので外側とみなす。単純な startsWith 比較だと "/a/bc" を "/a/b" 配下と誤判定するため、
// relative を使っている。
export function isWithinRoot(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath);
  return (
    relativePath === '' ||
    (!relativePath.startsWith(`..${path.sep}`) &&
      relativePath !== '..' &&
      !path.isAbsolute(relativePath))
  );
}

// 【補足】比較用のパス表記の集合を返す。正規化した絶対パスと、存在すれば realpath（シンボリックリンク解決後）。
export function getPathComparisonVariants(rawPath: string): Set<string> {
  const variants = new Set<string>([path.normalize(path.resolve(rawPath))]);
  try {
    variants.add(path.normalize(fs.realpathSync(rawPath)));
  } catch {
    // Non-existent paths still compare by their resolved lexical form.
    //
    // 日本語
    // 存在しないパスも、文字列として解決した形で比較する。
  }
  return variants;
}

// 【補足】2 つのパスの表記の集合に共通要素があれば同じ場所とみなす。
// 例: /tmp/link → /real/dir のシンボリックリンクなら、"/tmp/link" と "/real/dir" は同一と判定される。
export function arePathsEquivalent(left: string, right: string): boolean {
  const rightVariants = getPathComparisonVariants(right);
  for (const leftVariant of getPathComparisonVariants(left)) {
    if (rightVariants.has(leftVariant)) {
      return true;
    }
  }
  return false;
}
