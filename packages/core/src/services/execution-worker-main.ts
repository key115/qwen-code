/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 実行ワーカー（execution worker）プロセスのエントリーポイント。
// esbuild.config.js で 'execution-worker' という名前のバンドル（execution-worker.js）として
// 出力され、packages/core/src/services/container-execution-environment.ts がコンテナ内で
// `node execution-worker.js '<ExecutionWorkerOptions の JSON>'` の形で起動する。
// 処理の流れ:
//   1. console 出力を stderr に向ける（stdout は JSON 行プロトコル専用のため汚さない）
//   2. argv[2] の JSON からワーカー設定を読み、ワークスペースへ chdir する
//   3. execution-worker.ts を動的 import し、stdin/stdout で要求を処理し続ける
//   4. 入力（stdin）が閉じたら終了コード 0、例外なら stderr にメッセージを出して 1 で終了
// 実処理は execution-worker.ts の runExecutionWorker() にある。

import { Console } from 'node:console';
import type { ExecutionWorkerOptions } from './execution-environment.js';

// 【補足】stdout はホストとの通信路（1 行 1 JSON）なので、ライブラリ等が console.log しても
// プロトコルが壊れないよう、console の出力先を stdout/stderr とも stderr にした Console に差し替える。
globalThis.console = new Console(process.stderr, process.stderr);

// 【補足】ESM ではトップレベル await が使えるため、main 関数で包まずに直接 await している
// （Java の main メソッドに相当する処理をモジュール本体に書いている形）。
try {
  const options: ExecutionWorkerOptions = JSON.parse(process.argv[2] ?? '');
  process.chdir(options.workspace);
  // 【補足】chdir の後で動的 import（await import()）する。Config などの重いモジュール群の評価を
  // 作業ディレクトリ確定後に遅らせる意図と考えられる【推測】。
  const { createExecutionWorkerEnvironment, runExecutionWorker } = await import(
    './execution-worker.js'
  );
  await runExecutionWorker(
    createExecutionWorkerEnvironment(options),
    process.stdin,
    process.stdout,
  );
  process.exit(0);
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
}
