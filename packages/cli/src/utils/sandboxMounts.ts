/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import os from 'node:os';

// 【補足】このファイルの役割: SANDBOX_MOUNTS 等で指定されるマウント指定 `from[:to[:opts]]` を分解する。
// - to を省略すると from と同じパス、opts を省略すると 'ro'（読み取り専用）になる
// - Windows では `C:\path` のようにドライブレターにもコロンが含まれるため、先頭が `X:\` / `X:/` なら
//   3 文字目以降で最初のコロンを区切りとみなす
// 主な呼び出し元: packages/cli/src/serve/sandbox.ts（コンテナ起動時のマウント引数の組み立て）。
// platform は既定で実行環境の OS だが、テストで Windows の挙動を確認できるよう引数で差し替えられる。
export function parseSandboxMountSpec(
  rawMount: string,
  platform: NodeJS.Platform = os.platform(),
): { from: string; to: string; opts: string } {
  const mount = rawMount.trim();
  const mountSeparator =
    platform === 'win32' && /^[A-Za-z]:[\\/]/.test(mount)
      ? mount.indexOf(':', 2)
      : mount.indexOf(':');

  const from = mountSeparator === -1 ? mount : mount.slice(0, mountSeparator);
  const rest = mountSeparator === -1 ? '' : mount.slice(mountSeparator + 1);
  const [toPart, optsPart] = rest.split(':');

  return {
    from,
    to: toPart || from,
    opts: optsPart || 'ro',
  };
}
