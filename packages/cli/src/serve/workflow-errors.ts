/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ワークフロー（/workflows 機能）実行要求が ACP 子プロセスで
// 拒否されたときの errorKind を、デーモンの HTTP ステータスへ対応付ける。
// - ACP 子プロセス = 実際にエージェントを動かす `qwen` 子プロセス。デーモンとは ACP
//   （Agent Client Protocol, JSON-RPC ベース）で通信する。
// - 呼び出し元: serve/server/error-response.ts、serve/acp-http/dispatch.ts。

/**
 * Workflow refusals the ACP child reports with `data.errorKind`, and the HTTP
 * status each is answered with. None is a daemon fault, so each keeps its
 * message instead of collapsing into an internal error:
 *
 * - `workflow_invalid_params`: the request's own input was rejected.
 * - `workflow_args_unavailable`: a run from history was launched with `args`
 *   too large for its snapshot to keep, so it cannot be started again as the
 *   same run.
 * - `workflow_journal_unavailable`: a retry has no journal to resume; a rerun
 *   starts the run from the beginning.
 * - `workflow_run_live_elsewhere`: the run's checkpoint records a process that
 *   has not been seen to exit, so a retry would be the second runner on its
 *   journal.
 * - `workflow_not_recorded`: a retry could not record that the run is running
 *   again, which is what keeps another process from starting it a second
 *   time, so it did not start.
 *
 * 日本語
 * ACP 子プロセスが `data.errorKind` 付きで報告するワークフロー拒否と、それぞれに
 * 返す HTTP ステータス。どれもデーモンの不具合ではないので、内部エラー（500）に
 * まとめず、元のメッセージを保持して返す:
 *
 * - `workflow_invalid_params`: リクエスト自体の入力が拒否された。
 * - `workflow_args_unavailable`: 履歴から起動された実行の `args` が大きすぎて
 *   スナップショットに保存できず、同じ実行として再開できない。
 * - `workflow_journal_unavailable`: リトライ（retry）で再開するためのジャーナルが無い。
 *   再実行（rerun）なら最初から始められる。
 * - `workflow_run_live_elsewhere`: 実行のチェックポイントに、終了が確認されていない
 *   プロセスが記録されているため、リトライすると同じジャーナルに 2 つ目の実行者が
 *   生まれてしまう。
 * - `workflow_not_recorded`: リトライで「再び実行中である」ことを記録できなかった。
 *   その記録こそが別プロセスによる二重起動を防ぐものなので、開始しなかった。
 *
 * 【補足】400 = 入力不正、409 = 状態の競合（Conflict）、503 = 一時的に処理不能
 * （再試行で成功しうる）という HTTP の意味付けに沿っている。
 * `Readonly<Record<string, number>>` は「文字列キー → 数値」の読み取り専用マップ型
 * （Java の Collections.unmodifiableMap(Map<String,Integer>) に相当）。
 */
const WORKFLOW_REQUEST_ERROR_STATUS: Readonly<Record<string, number>> = {
  workflow_invalid_params: 400,
  workflow_args_unavailable: 409,
  workflow_journal_unavailable: 409,
  workflow_run_live_elsewhere: 409,
  workflow_not_recorded: 503,
};

/** The HTTP status for a workflow `errorKind`, or `undefined` for any other. （ワークフローの `errorKind` に対応する HTTP ステータス。それ以外なら `undefined`） */
// 【補足】Object.hasOwn() で「自身のプロパティか」を確認するのは、'toString' のような
// プロトタイプ由来のキーを誤って一致させないため。呼び出し元:
// serve/server/error-response.ts、serve/acp-http/dispatch.ts。
export function workflowRequestErrorStatus(kind: unknown): number | undefined {
  return typeof kind === 'string' &&
    Object.hasOwn(WORKFLOW_REQUEST_ERROR_STATUS, kind)
    ? WORKFLOW_REQUEST_ERROR_STATUS[kind]
    : undefined;
}
