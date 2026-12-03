/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 开源 worker runtime 入口：与包根主入口注入同一套依赖，只是换成 worker 形态的基座。
 *
 * 日本語
 * オープンソース版の Worker ランタイムの入口。パッケージ直下のメイン入口と同じ依存関係を注入し、
 * 土台だけを Worker 形態に置き換えたもの。
 * 【補足】`@qwen-code/cli/worker` として公開される（package.json の exports）。
 * このモジュールを読み込むだけで runWorkerCli() が実行される（`void` は戻り値の Promise を意図的に待たないことを示す）。
 * 製品側ホストが独自の引数で起動したい場合のために runWorkerCli も再エクスポートしている。
 * 実体は src/worker/workerRuntime.ts。
 */

import { runWorkerCli } from './src/worker/workerRuntime.js';

void runWorkerCli();

export { runWorkerCli } from './src/worker/workerRuntime.js';
