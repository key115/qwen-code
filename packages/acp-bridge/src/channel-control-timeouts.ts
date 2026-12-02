/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの「チャネルワーカー」（Slack/DingTalk 等の
// 外部チャット連携を動かす子プロセス）の起動・停止タイムアウトと、チャネル制御 API の
// クライアント側デフォルトタイムアウトを一か所で定義する。
// - packages/cli/src/serve/channel-worker-supervisor.ts が起動待ち・停止猶予（STOP/KILL GRACE）に使う。
// - packages/cli/src/serve/run-qwen-serve.ts / channel-control-capacity.ts がワークスペース上限に使う。
// - packages/sdk-typescript/src/daemon/DaemonClient.ts が CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS を
//   チャネル制御リクエストの既定タイムアウトとして使う（サブパス `@qwen-code/acp-bridge/channelControlTimeouts` 経由）。
// サーバー（デーモン）と SDK が同じ値を共有することで、両者のタイムアウト計算がずれないようにしている。

/** @deprecated Compatibility value; internal capacity policies are independent. （互換性のためだけに残している値。内部の容量ポリシーはこの値とは独立している） */
export const MAX_DAEMON_WORKSPACES = 25;
// 【補足】チャネルワーカー子プロセスが ready を報告するまで待つ上限（30 秒）。
export const CHANNEL_WORKER_STARTUP_TIMEOUT_MS = 30_000;
// 【補足】停止要求後、ワーカーが自発的に終了するのを待つ猶予（10 秒）。超えたら強制終了（kill）に進む。
export const CHANNEL_WORKER_STOP_GRACE_MS = 10_000;
// 【補足】強制終了（SIGKILL 相当）後にプロセス終了を確認するまで待つ猶予（2 秒）。
export const CHANNEL_WORKER_KILL_GRACE_MS = 2_000;
// 【補足】サーバー側の最悪所要時間に上乗せするクライアント側の余裕（ネットワーク遅延等の吸収用）。
export const CHANNEL_CONTROL_CLIENT_HEADROOM_MS = 30_000;

// 【補足】チャネル制御 1 回で扱えるワークスペース数の上限。下のタイムアウト計算の前提にもなる。
export const MAX_CHANNEL_CONTROL_WORKSPACES = 25;
// 【補足】1 ワーカーの停止に掛かり得る最大時間 = 自発終了の猶予 + 強制終了の猶予。
const CHANNEL_WORKER_STOP_TIMEOUT_MS =
  CHANNEL_WORKER_STOP_GRACE_MS + CHANNEL_WORKER_KILL_GRACE_MS;

// A replacement can stop and start every workspace, then perform the same
// bounded work again while rolling back. The SDK timeout must cover that full
// server-side transaction so it never reports a false failure while the
// non-cancellable mutation continues in the daemon.
//
// 日本語
// 置き換え（replacement）操作は全ワークスペースを停止・起動し、ロールバック時には
// 同じ上限付きの作業をもう一度行う可能性がある。SDK 側のタイムアウトはこのサーバー側
// トランザクション全体をカバーしなければならない。そうしないと、デーモン内で取り消し
// 不能な変更がまだ進行中なのに、SDK が誤って失敗を報告してしまう。
// 【補足】計算式: 2（本処理 + ロールバック）× 25 ワークスペース ×（停止 12 秒 + 起動 30 秒）
// + 余裕 30 秒 = 2,130,000 ms（約 35.5 分）。
export const CHANNEL_CONTROL_DEFAULT_TIMEOUT_MS =
  2 *
    MAX_CHANNEL_CONTROL_WORKSPACES *
    (CHANNEL_WORKER_STOP_TIMEOUT_MS + CHANNEL_WORKER_STARTUP_TIMEOUT_MS) +
  CHANNEL_CONTROL_CLIENT_HEADROOM_MS;
