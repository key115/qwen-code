#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// --- Global Entry Point ---
// --- グローバルなエントリポイント ---

// 【補足】このファイルの役割: `qwen` コマンドの最上位エントリポイント。ビルド後は dist/index.js となり、
// package.json の "bin"（qwen）と "main" がここを指す。先頭の `#!/usr/bin/env node`（shebang）により
// Unix 系では `qwen ...` と打つだけで Node.js で実行される。
// やっていることは「起動引数を見て、どのモジュールを動的 import するかを決める」だけ:
//   1. `qwen managed-runtime-bootstrap`             → src/serve/managed-runtime-bootstrap.ts
//      （制御プレーンが SSH 越しに呼ぶ、Managed Runtime の起動・観測・停止プロトコル）
//   2. `qwen managed-runtime-bootstrap-worker <dir>` → src/serve/managed-runtime-ssh-worker.ts
//      （上の bootstrap が spawn するワーカープロセス。<dir> は状態ディレクトリ）
//   3. `qwen --workspace-recovery-worker`           → src/serve/workspace-recovery-worker.ts
//   4. それ以外（通常の対話/非対話 CLI）              → src/cli.ts の runCliEntryPoint()
// 【補足】なぜ静的 import ではなく `import()`（動的 import、Promise を返す）なのか:
// 静的 import だと、内部ワーカーとして起動しただけでも CLI 全体（UI・設定・core 一式）が読み込まれ、
// 起動が遅くなり、余計な副作用（設定読み込みなど）も走る。分岐してから必要なモジュールだけを読むことで、
// 内部用ワーカーを軽量・独立に保っている。なお src/cli.ts の runCliEntry() にも同様の分岐があり、
// esbuild でバンドルした単一ファイル版（dist/cli.js）はそちらで振り分ける。ここ（npm パッケージ版の入口）は
// 「CLI のモジュールグラフ自体を読み込まない」ための前段の近道。
// 【補足】`.js` 拡張子で .ts を import しているのは、TypeScript の ESM ではコンパイル後のファイル名で書く決まりのため。

// Java's private stdio worker bypasses the normal CLI module graph.
// Java 側（packages/managed-agent-server）が stdio 経由で起動する内部専用ワーカーは、
// 通常の CLI のモジュールグラフ（src/cli.ts 以下の import 群）を経由しない。
// 【補足】下の三項演算子のネストは if/else if の連鎖と同じ意味。引数の個数（process.argv.length）まで
// 厳密に一致させているのは、ユーザーが偶然同名の引数を付けて通常 CLI を起動した場合に誤判定しないため。
// process.argv は [node 実行ファイル, スクリプトパス, 第1引数, ...] なので、length === 3 は「引数 1 個」を意味する。
const startup =
  process.argv.length === 3 && process.argv[2] === 'managed-runtime-bootstrap'
    ? import('./src/serve/managed-runtime-bootstrap.js').then(
        ({ runManagedRuntimeBootstrap }) => runManagedRuntimeBootstrap(),
      )
    : process.argv.length === 4 &&
        process.argv[2] === 'managed-runtime-bootstrap-worker'
      ? import('./src/serve/managed-runtime-ssh-worker.js').then(
          ({ runManagedRuntimeBootstrapWorker }) =>
            runManagedRuntimeBootstrapWorker(process.argv[3]!),
        )
      : process.argv.length === 3 &&
          process.argv[2] === '--workspace-recovery-worker'
        ? import('./src/serve/workspace-recovery-worker.js').then(
            ({ runWorkspaceRecoveryWorker }) => runWorkspaceRecoveryWorker(),
          )
        : import('./src/cli.js').then(({ runCliEntryPoint }) =>
            runCliEntryPoint(),
          );

// 【補足】起動処理が例外で失敗した場合の最終防衛線。メッセージを stderr に書き、
// その書き込みが完了してから（write のコールバック内で）終了コード 1 で終了する。
// 書き込み完了前に process.exit すると、パイプ出力ではメッセージが失われることがあるため。
// `void` は「Promise を意図的に待たない」ことを明示し、lint の floating-promise 警告を避ける書き方。
void startup.catch((error: unknown) => {
  process.stderr.write(
    `${error instanceof Error ? error.message : 'CLI startup failed.'}\n`,
    () => process.exit(1),
  );
});
