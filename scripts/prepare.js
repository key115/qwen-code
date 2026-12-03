/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ルート package.json の "prepare" スクリプト（`node scripts/prepare.js`）本体。
// npm/pnpm は `install` の最後に自動で "prepare" を実行するため、依存インストール直後に
//   1. husky（git フックの設定）
//   2. npm run build（全パッケージの TypeScript ビルド）
//   3. npm run bundle（dist/cli.js への esbuild バンドル）
// が順に走る。これによりクローン直後でも CLI やパッケージのテストが dist/ を参照できる。
// 環境変数 QWEN_SKIP_PREPARE が設定されていれば重い処理を省略する（リリース系ワークフロー向け）。
import { spawnSync } from 'node:child_process';

// Release workflow jobs set this when they run explicit build/bundle steps after
// npm ci. Workflows that rely on prepare-during-install should leave it unset.
//
// 日本語
// リリースワークフローのジョブは、npm ci の後で build/bundle を明示的に実行するため、この変数を設定する。
// インストール時の prepare に build を任せているワークフローでは設定しないこと。
// 【補足】'1' と 'true'（大文字小文字を区別しない）だけを「有効」とみなす。`??` は左辺が
// null/undefined のときだけ右辺を使う演算子（Java の Objects.requireNonNullElse に近い）。
const skipPrepare = ['1', 'true'].includes(
  (process.env.QWEN_SKIP_PREPARE ?? '').toLowerCase(),
);

if (skipPrepare) {
  // The heavy build/bundle/husky are skipped, but git-commit.ts (gitignored,
  // imported by e.g. cli's systemInfo) is still required to build or typecheck
  // the packages that import it. Generate it here so a later per-workspace
  // build/typecheck — such as the review tooling's — doesn't fail on the
  // missing module. The non-skip path generates it via `npm run build`.
  //
  // 日本語
  // 重い build/bundle/husky は省略するが、git-commit.ts（.gitignore 対象で、例えば cli の
  // systemInfo が import している生成ファイル）は、それを import するパッケージのビルドや
  // 型チェックに必須である。そのためここで生成しておき、後続のワークスペース単位の
  // build/typecheck（レビュー用ツールが行うものなど）がモジュール欠落で失敗しないようにする。
  // 省略しない通常経路では `npm run build` の中で生成される。
  run('npm', ['run', 'generate']);
  console.log(
    'Skipping prepare build/bundle/husky because QWEN_SKIP_PREPARE is set.',
  );
  process.exit(0);
}

run('husky');
run('npm', ['run', 'build']);
run('npm', ['run', 'bundle']);

// 【補足】子プロセスを同期実行し、失敗したら prepare 全体を終了コード付きで止めるヘルパー。
// - shell: Windows では npm が npm.cmd なので、シェル経由でないと起動できない。
// - stdio: 'inherit' で子プロセスの出力をそのまま端末に流す。
// 起動失敗（error）、シグナルによる強制終了（signal）、0 以外の終了コード（status）を個別に報告する。
// 関数宣言は巻き上げ（hoisting）されるので、ファイル上部から呼び出せる。
function run(command, args = []) {
  const result = spawnSync(command, args, {
    shell: process.platform === 'win32',
    stdio: 'inherit',
  });

  const label = args.length ? `${command} ${args.join(' ')}` : command;

  if (result.error) {
    console.error(`prepare: ${label} failed: ${result.error.message}`);
    process.exit(1);
  }

  if (result.signal) {
    console.error(`prepare: ${label} killed by signal ${result.signal}`);
    process.exit(1);
  }

  if (result.status !== 0) {
    console.error(`prepare: ${label} exited with status ${result.status}`);
    process.exit(result.status ?? 1);
  }
}
