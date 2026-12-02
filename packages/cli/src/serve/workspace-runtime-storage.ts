/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SessionService,
  Storage,
  type SessionServiceOptions,
} from '@qwen-code/qwen-code-core';
import type { WorkspaceRuntime } from './workspace-registry.js';
import { resolveRuntimeWorktreeRootSetting } from './server/worktree-root.js';

// 【補足】このファイルの役割: serve デーモンが扱う各ワークスペースランタイム（WorkspaceRuntime、
// workspace-registry.ts で定義）ごとに、セッション保存先（runtime base dir）を切り替えるための薄いヘルパー。
// - runWithWorkspaceRuntimeStorage: 渡したコールバックの実行中だけ、core の Storage が参照する
//   ランタイム基底ディレクトリをそのランタイム専用のものに固定する。
// - createWorkspaceRuntimeSessionService: そのランタイムの cwd・保存先・worktree 設定で SessionService を作る。
// 主な呼び出し元: serve/server/session-restore.ts、serve/acp-http/dispatch.ts、serve/server.ts、serve/routes/session.ts など。
// これが無いと、複数ワークスペースを 1 つのデーモンで扱うときにセッションファイルが
// プライマリ（起動時）ワークスペースの保存先に混ざってしまう。

// 【補足】Storage.runWithResolvedRuntimeBaseDir は AsyncLocalStorage（Node.js の非同期コンテキスト伝播。
// Java の ThreadLocal に近いが、await をまたいでも値が引き継がれる）で保存先を固定して fn を実行する。
// fn が Promise を返す場合も、その非同期処理の中で保存先が有効なまま保たれる。
// Pick<WorkspaceRuntime, 'sessionRuntimeBaseDir'> は「そのプロパティだけを持つ型」で、部分オブジェクトも渡せる（テスト等で便利【推測】）。
export function runWithWorkspaceRuntimeStorage<T>(
  runtime: Pick<WorkspaceRuntime, 'sessionRuntimeBaseDir'>,
  fn: () => T,
): T {
  return Storage.runWithResolvedRuntimeBaseDir(
    runtime.sessionRuntimeBaseDir,
    fn,
  );
}

// 【補足】ランタイムに紐づく SessionService（セッション一覧・読み込み等を担う core のサービス）を生成する。
// worktreeRoot の決定順: 1) 呼び出し側が options で明示した値 → 2) ランタイムに env（環境変数メタデータ）が
// ある場合はそのランタイムの設定から解決（不正値なら番兵文字列が返る。worktree-root.ts 参照）→ 3) 未指定。
// Omit<..., 'runtimeBaseDir'> により、保存先は呼び出し側が上書きできず必ずランタイムの値が使われる。
// `...(cond ? { worktreeRoot } : {})` は「値があるときだけプロパティを足す」TypeScript/JS の定番イディオム。
export function createWorkspaceRuntimeSessionService(
  runtime: WorkspaceRuntime,
  options: Omit<SessionServiceOptions, 'runtimeBaseDir'> = {},
): SessionService {
  const worktreeRoot =
    options.worktreeRoot ??
    (runtime.env !== undefined
      ? resolveRuntimeWorktreeRootSetting(runtime)
      : undefined);
  return new SessionService(runtime.workspaceCwd, {
    ...options,
    ...(worktreeRoot !== undefined ? { worktreeRoot } : {}),
    runtimeBaseDir: runtime.sessionRuntimeBaseDir,
  });
}
