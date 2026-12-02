/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PackageJson as BasePackageJson } from 'read-package-up';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 【補足】このファイルの役割: 実行中の CLI パッケージ自身の package.json を読み込んで返す（バージョン表示、
// 更新確認、サンドボックスイメージ URI の取得などに使う）。
// 主な呼び出し元: packages/cli/src/ui/utils/updateCheck.ts、packages/cli/src/config/agent-execution.ts。
// PackageJson は read-package-up の型に、独自フィールド config.sandboxImageUri を交差型（`&`）で追加したもの。
export type PackageJson = BasePackageJson & {
  config?: {
    sandboxImageUri?: string;
  };
};

// 【補足】ESM では CommonJS の __filename/__dirname が使えないため、import.meta.url（このモジュールの URL）から作る。
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 【補足】読み込み結果のキャッシュ（モジュールスコープ）。2 回目以降の getPackageJson() はファイルを読まない。
let packageJson: PackageJson | undefined;

// 【補足】このファイルの位置から親ディレクトリを遡って最初に見つかる package.json を返す。
// read-package-up は動的 import（`await import(...)`）で必要になったときだけ読み込み、起動時間を節約している。
export async function getPackageJson(): Promise<PackageJson | undefined> {
  if (packageJson) {
    return packageJson;
  }

  const { readPackageUp } = await import('read-package-up');
  const result = await readPackageUp({ cwd: __dirname });
  if (!result) {
    // TODO: Maybe bubble this up as an error.
    //
    // 日本語
    // TODO: エラーとして呼び出し元に伝えることを検討する。
    return;
  }

  packageJson = result.packageJson;
  return packageJson;
}
