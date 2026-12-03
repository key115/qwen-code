/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: git の pre-commit フック本体。.husky/pre-commit が
// `npm run pre-commit`（package.json の "pre-commit": "node scripts/pre-commit.js"）を
// 実行し、ここで lint-staged を API として呼び出してステージ済みファイルだけに
// prettier/eslint 等を適用する。失敗（終了コード 1）するとコミットが中断される。
// 【補足】トップレベル await を使っているのは ESM モジュールだから
// （CommonJS では関数の外で await できない）。
import { execSync } from 'node:child_process';
import lintStaged from 'lint-staged';

try {
  // Get repository root
  // リポジトリのルートディレクトリを取得する
  // 【補足】サブディレクトリからコミットしても lint-staged の設定解決が
  // ルート基準になるよう、cwd として渡す。
  const root = execSync('git rev-parse --show-toplevel').toString().trim();

  // Run lint-staged with API directly
  // CLI を経由せず、lint-staged を API として直接実行する
  const passed = await lintStaged({ cwd: root });

  // Exit with appropriate code
  // 結果に応じた終了コードで終了する（成功なら 0、失敗なら 1 でコミット中断）
  process.exit(passed ? 0 : 1);
} catch {
  // Exit with error code
  // 例外（git が無い、lint-staged の内部エラー等）でもエラーコードで終了する
  process.exit(1);
}
