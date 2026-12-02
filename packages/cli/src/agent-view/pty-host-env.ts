/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: PTY ホストプロセスへ秘密情報を渡す環境変数名の定数。
// supervisor（pty-host-process.ts）が PTY ホストの子プロセスを起動するとき、
// 認証トークンとホスト ID をこれらの環境変数で渡し、子プロセス側
// （pty-host-process.ts の runAgentViewPtyHostProcess()）が読み取って接続相手の認証に使う。
// pty-host.ts はこれらをワーカーへ引き継がない環境変数として除外するためだけに参照する。
// コマンドライン引数ではなく環境変数を使うのは、ps コマンド等で他ユーザーに
// トークンが見えるのを避けるためと【推測】。
// 依存の少ない独立ファイルにしているのは、軽量に import できるようにするためと【推測】。
export const PTY_HOST_AUTH_TOKEN_ENV = 'QWEN_AGENT_VIEW_PTY_HOST_TOKEN';
export const PTY_HOST_ID_ENV = 'QWEN_AGENT_VIEW_PTY_HOST_ID';
