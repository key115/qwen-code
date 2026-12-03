/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { AsyncLocalStorage } from 'node:async_hooks';

// 【補足】このファイルの役割:
// モデルリクエストのリトライ設定（最大試行回数、fetch エラーを再試行するか）を、引数で
// 引き回さずに非同期処理の奥まで届けるための仕組み。
// AsyncLocalStorage は Node.js の機能で、Java の ThreadLocal に相当するものを
// 「非同期の呼び出し連鎖（await をまたいでも）」単位で実現する。
// config/config.ts が withModelRequestRetryConfig で設定を束縛し、その中で実行された
// リトライ処理が getModelRequestRetryConfig で現在の設定を読む。

/** Session configuration binding; never part of the inference or wire contract. （セッション設定の束縛。推論や通信の契約には決して含まれない） */
export interface ModelRequestRetryConfig {
  getMaxAttempts(): number;
  getRetryFetchErrors(): boolean;
}
const configScope = new AsyncLocalStorage<ModelRequestRetryConfig>();
// 【補足】現在の非同期コンテキストに束縛された設定を返す。束縛の外で呼ぶと undefined。
export const getModelRequestRetryConfig = () => configScope.getStore();
// 【補足】config を束縛した状態で run を実行する。run の中から始まった非同期処理すべてで
// getModelRequestRetryConfig() がこの config を返す。
export function withModelRequestRetryConfig<T>(
  config: ModelRequestRetryConfig,
  run: () => T,
): T {
  return configScope.run(config, run);
}
