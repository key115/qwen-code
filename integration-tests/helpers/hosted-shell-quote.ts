/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// #14147: the POSIX single-quote escape the hosted gate drivers each used
// to carry as a private const (four copies: hosted-shell-output-driver,
// hosted-provider-control-driver, hosted-workspace-tool-turn-driver,
// hosted-monitor-run-fault-driver).
//
// 日本語
// #14147: Hosted ゲート用ドライバーがそれぞれ private な定数として持っていた POSIX シングルクォート
// エスケープ（4 つのコピー: hosted-shell-output-driver, hosted-provider-control-driver,
// hosted-workspace-tool-turn-driver, hosted-monitor-run-fault-driver）を共通化したもの。
// 【補足】このファイルの役割: シェルコマンド文字列（エージェントに実行させる run_shell_command 等の
// 引数）にパスや任意文字列を安全に埋め込むためのクォート関数を提供する。

/** Quote a value for embedding in a POSIX single-quoted shell string. （POSIX シェルのシングルクォート文字列に埋め込めるよう値をクォートする。） */
// 【補足】シングルクォート内ではエスケープが効かないため、値中の ' を「' を閉じる → "'" → ' を開き直す」
// の 5 文字 '"'"' に置き換える。例: it's → 'it'"'"'s'。replaceAll は ES2021 の全置換メソッド。
export const quotePosix = (value: string) =>
  "'" + value.replaceAll("'", "'\"'\"'") + "'";
