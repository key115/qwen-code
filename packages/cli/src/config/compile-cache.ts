/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Node.js のコンパイルキャッシュ（module.enableCompileCache() で有効にする、
// V8 のコンパイル結果をディスクに保存して次回起動を速くする仕組み）のディレクトリを、子プロセスへ引き継ぐ。
// - scripts/cli-entry.js がプロセス内の高速起動経路でキャッシュを有効にし、`serve` サブコマンドで
//   NODE_COMPILE_CACHE が未設定の場合だけ、そのディレクトリを QWEN_CODE_PENDING_COMPILE_CACHE に「保留中」として置く。
// - packages/cli/src/config/environment.ts（環境変数の読み込み完了時）と
//   packages/cli/src/serve/fast-path-settings.ts が publishPendingCompileCache() を呼び、
//   NODE_COMPILE_CACHE として公開する（以後に起動する子プロセスが同じキャッシュを使う）。
// 【推測】.env や settings の env を読み込んだ後に公開するのは、そこで指定された NODE_COMPILE_CACHE や
// NODE_DISABLE_COMPILE_CACHE=1 を優先するため。
const PENDING_COMPILE_CACHE_ENV = 'QWEN_CODE_PENDING_COMPILE_CACHE';

// 【補足】保留中の変数は常に削除し（子プロセスに残さない）、NODE_COMPILE_CACHE が未設定で
// キャッシュが無効化されていない場合だけ NODE_COMPILE_CACHE に設定する。
// env を引数で受け取るのはテストで process.env 以外を渡すため。
export function publishPendingCompileCache(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const pendingDirectory = env[PENDING_COMPILE_CACHE_ENV];
  delete env[PENDING_COMPILE_CACHE_ENV];
  if (
    pendingDirectory &&
    !env['NODE_COMPILE_CACHE'] &&
    env['NODE_DISABLE_COMPILE_CACHE'] !== '1'
  ) {
    env['NODE_COMPILE_CACHE'] = pendingDirectory;
  }
}
