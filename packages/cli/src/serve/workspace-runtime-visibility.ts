/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { WorkspaceRuntimeProvenance } from './managed-scratch-workspace.js';

// 【補足】このファイルの役割: ワークスペースランタイムが「内部用（利用者に見せない）」かどうかを判定する。
// provenance（由来）は managed-scratch-workspace.ts で定義される 'existing' | 'managed-scratch' |
// 'live-conversation' のユニオン型で、'live-conversation'（ライブ会話用に内部で作られたランタイム）のみ内部扱い。
// 主な呼び出し元: serve/server/session-restore.ts、serve/server/pr-watch-deps.ts、serve/acp-http/index.ts。
// 内部ランタイムは一覧表示や永続化済みセッションの復元対象から外す等、扱いを分けるために使われる。
// 引数の型は構造的型付け（Java の nominal typing と異なり、形が合えば何でも渡せる）で
// provenance を持つオブジェクトなら WorkspaceRuntime 以外でも受け取れる。

export function isInternalWorkspaceRuntime(runtime: {
  readonly provenance?: WorkspaceRuntimeProvenance;
}): boolean {
  return runtime.provenance === 'live-conversation';
}
