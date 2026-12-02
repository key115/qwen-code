/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: git リポジトリを「初期ブランチ名 main」で初期化する小さなヘルパー。
// 【補足】ユーザー環境の git 設定（init.defaultBranch）に依存せず、常に main ブランチで始めるために使う。
// 【補足】主な呼び出し元: packages/core/src/services/gitWorktreeService.ts の initializeRepository()
// （worktree 作成前に元ディレクトリをリポジトリ化する処理）。
// 【補足】`import type` は型情報だけを取り込む ESM 構文で、コンパイル後の JS には import が残らない
// （Java の import と違い、実行時に依存モジュールを読み込まない）。
import type { SimpleGit } from 'simple-git';

// 【補足】手順:
// 1. `git init`（引数 false = bare リポジトリではない通常のリポジトリ）を実行する。
// 2. `git symbolic-ref HEAD refs/heads/main` で HEAD を main ブランチに向け直す。
//    まだコミットが無い状態なので、これで最初のコミットが main 上に作られる。
//    `git init -b main` を使わないのは【推測】古い git（2.28 未満）では -b オプションが無いため。
export async function initRepositoryWithMainBranch(
  git: SimpleGit,
): Promise<void> {
  await git.init(false);
  await git.raw(['symbolic-ref', 'HEAD', 'refs/heads/main']);
}
