/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';

// 【補足】このファイルの役割: サンドボックス（Docker/Podman コンテナ）内のパスが、コンテナの作業ディレクトリ
// （containerWorkdir）配下にあるかを判定する。
// 主な呼び出し元: packages/cli/src/serve/sandbox.ts（PATH/PYTHONPATH や仮想環境のパスをコンテナに渡すかの判定）。
// 判定前に正規化する: `\` を `/` に変換 → posix 形式で normalize（`..` などを解決）→ 末尾の `/` を削除 → 小文字化。
// 小文字化により大文字小文字を区別しない比較になる（Windows ホスト由来のパスを考慮【推測】）。
// 単純な startsWith だと `/work` と `/workspace` を混同するため、`${workdir}/` との前方一致で判定している。
export function isContainerPathWithinWorkdir(
  containerWorkdir: string,
  containerPath: string,
): boolean {
  const normalize = (value: string) => {
    const normalized = path.posix
      .normalize(value.replace(/\\/g, '/'))
      .replace(/\/+$/, '')
      .toLowerCase();
    return normalized || '/';
  };

  const normalizedWorkdir = normalize(containerWorkdir);
  const normalizedPath = normalize(containerPath);

  if (normalizedWorkdir === '/') {
    return normalizedPath.startsWith('/');
  }

  return (
    normalizedPath === normalizedWorkdir ||
    normalizedPath.startsWith(`${normalizedWorkdir}/`)
  );
}
