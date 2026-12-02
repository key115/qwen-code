/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（qwen serve）が動くホストに `git` コマンドがあるかを一度だけ
// 調べ、結果をプロセス内にキャッシュする。Web Shell の「Git リポジトリをクローンしてワークスペース作成」
// 機能を出すかどうかの判定に使う。
// 呼び出し元: ./server.ts（ケイパビリティ応答で createWorkspaceRuntime と組み合わせて判定）、
// ./run-qwen-serve.ts（gitWorkspaceCloneAvailable の算出）。

import { execFileSync } from 'node:child_process';

// 【補足】モジュールスコープのキャッシュ。undefined = 未調査、true/false = 調査済みの結果。
let cached: boolean | undefined;

/**
 * Probes the daemon host's `git` binary once. Sandboxed or minimal hosts may
 * not ship one, and the Web Shell must hide cloning rather than offer an
 * affordance that always fails.
 *
 * 日本語
 * デーモンのホスト上の `git` バイナリを 1 回だけ調べる。サンドボックス化された環境や最小構成のホストには
 * git が無いことがあり、その場合 Web Shell は必ず失敗する操作を見せるのではなく、クローン機能を隠す必要がある。
 *
 * 【補足】`git --version` を同期実行（execFileSync、シェルを介さない）し、成功すれば true。
 * 未インストール（ENOENT）や 3 秒タイムアウトなど例外なら false。stdio は捨て、Windows では
 * コンソール窓を出さない（windowsHide）。同期呼び出しだがキャッシュにより実行は初回のみ。
 */
export function isGitAvailable(): boolean {
  if (cached !== undefined) return cached;
  try {
    execFileSync('git', ['--version'], {
      stdio: 'ignore',
      timeout: 3000,
      windowsHide: true,
    });
    cached = true;
  } catch {
    cached = false;
  }
  return cached;
}
