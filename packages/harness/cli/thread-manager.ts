/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Protocol hosts import this subpath instead of reaching into CLI internals.
// プロトコルのホスト（ACP/SDK などセッションを外部から操作する側）は、CLI 内部のファイルを直接参照せず、このサブパスを import する。
// 【補足】このファイルの役割: `@qwen-code/cli/thread-manager` として公開される入口（package.json の exports で定義）。
// セッション（スレッド）のライフサイクルを管理する ThreadManager と、その周辺の型だけを再エクスポートする。
// `export type` / `export type *` は型情報だけを公開し、実行時の JavaScript には何も出力されない（Java には無い TS 固有の仕組み）。
export {
  ThreadManager,
  type ThreadManagerEvent,
  type ThreadManagerObserver,
  type ThreadManagerParams,
  type ThreadOpenRequest,
} from './src/thread-manager/threadManager.js';
export type * from './src/thread-manager/thread-session/contract/hostContext.js';
export type { ThreadHostTokenSource } from './src/thread-manager/thread-session/contract/hostTokenSource.js';
export type { SessionQueryRunner } from './src/thread-manager/thread-session/query/sessionQueryRunner.js';
export type * from './src/thread-manager/thread-session/contract/threadSessionTypes.js';
export type { ThreadForkRequest } from './src/thread-manager/thread-session/contract/threadOpenRequest.js';
