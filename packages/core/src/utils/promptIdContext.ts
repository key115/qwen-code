/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 非同期処理の呼び出しチェーン全体で「現在処理中のプロンプト ID」と
// 「TODO 作業チェーン ID」を暗黙的に受け渡すためのコンテキストを定義する。
// AsyncLocalStorage（Node.js の非同期コンテキスト。Java の ThreadLocal に近いが、スレッドではなく
// async/await や Promise の継続単位で値が引き継がれる）を使うため、引数でバケツリレーせずに
// 深い階層の関数から `getStore()` で取得できる。
// 主な利用箇所: packages/cli/src/ui/hooks/use-llm-stream.ts（promptIdContext.run でプロンプト送信を包む）、
// packages/core/src/core/coreToolScheduler.ts（ツール実行時に todoWorkChainContext を引き継ぐ）。
import { AsyncLocalStorage } from 'node:async_hooks';

// 【補足】ユーザーのプロンプト 1 回ごとに振られる ID。`promptIdContext.run(id, fn)` の内側で
// 実行される非同期処理からは `promptIdContext.getStore()` で取得できる（外側では undefined）。
export const promptIdContext = new AsyncLocalStorage<string>();
// 【補足】TODO に紐づく一連の作業（バックグラウンドタスクやシェル、ループ起床など）を同じチェーンとして
// 追跡するための ID。coreToolScheduler.ts や agents/background-tasks.ts などで run/getStore される。
export const todoWorkChainContext = new AsyncLocalStorage<string>();
