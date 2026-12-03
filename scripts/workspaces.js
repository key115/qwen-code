/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// 【補足】このファイルの役割: ルート package.json の "workspaces"（モノレポ内の
// パッケージ配置を表す glob パターンの配列）を実際の package.json パスの一覧に展開する。
// - scripts/version.js がバージョン一括更新前に全マニフェストを退避する際に使う。
// - scripts/clean.js（各ワークスペースの dist 削除）や scripts/release-packages.mjs
//   からも import される。テストは scripts/tests/workspaces.test.js。
// git ls-files に頼らずファイルシステムだけで列挙するため、git 管理外の展開物でも動く。

// 【補足】Windows のパス区切り "\\" を "/" に揃える。glob パターンは "/" 区切りが前提で、
// 結果の重複判定（Set）も同じ表記にしておかないと同一ファイルが別物扱いになるため。
function toGlobPath(filePath) {
  return filePath.replaceAll('\\', '/');
}

// 【補足】workspaces パターン配列を先頭から順に評価し、該当する package.json の
// 相対パスをソート済み配列で返す。
// 1. "packages/*" のような通常パターン → `<パターン>/package.json` に一致したものを追加
// 2. "!packages/foo" のような否定パターン → それまでに追加済みの一致分を削除
// 順序に意味があるのは npm/pnpm の workspaces 指定と同じ（後の否定が前の追加を打ち消す）。
// root は glob の基準ディレクトリ（cwd）。戻り値は root からの相対パス。
export function getWorkspacePackageJsonPaths(root, workspaces) {
  const packageJsonPaths = new Set();

  for (const workspace of workspaces) {
    const isExcluded = workspace.startsWith('!');
    const pattern = toGlobPath(isExcluded ? workspace.slice(1) : workspace);
    const matches = globSync(`${pattern}/package.json`, { cwd: root });

    for (const match of matches) {
      const packageJsonPath = toGlobPath(match);

      if (isExcluded) {
        packageJsonPaths.delete(packageJsonPath);
      } else {
        packageJsonPaths.add(packageJsonPath);
      }
    }
  }

  return [...packageJsonPaths].sort();
}

// 【補足】ワークスペースのうち、package.json に "test:ci" スクリプトを持つものだけを返す。
// 本番スクリプトからは使われず、scripts/tests/release-workflow.test.js や
// unit-vitest-configs.test.ts などのテストが「CI でテストするパッケージ集合」を
// 1 か所で定義するために使う（各テストが別々に選択ロジックを持つと食い違うため）。
// `scripts?.['test:ci']` の `?.` はオプショナルチェーン: scripts が無い package.json でも
// 例外にならず undefined になる（Java の null チェックを短く書いたもの）。
export function getTestCiWorkspacePackageJsonPaths(root) {
  const { workspaces } = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8'),
  );

  return getWorkspacePackageJsonPaths(root, workspaces).filter(
    (packageJsonPath) => {
      const { scripts } = JSON.parse(
        readFileSync(join(root, packageJsonPath), 'utf8'),
      );
      return Boolean(scripts?.['test:ci']);
    },
  );
}
