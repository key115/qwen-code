/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Determines if we should attempt to launch a browser for authentication
 * based on the user's environment.
 *
 * This is an adaptation of the logic from the Google Cloud SDK.
 *
 * 日本語
 * ユーザーの環境から判断して、認証のためにブラウザを起動してよいかを判定する。
 * Google Cloud SDK のロジックを移植したもの。
 *
 * 【補足】このファイルの役割: OAuth ログインなどでブラウザを自動で開くかどうかの判定。
 * - 呼び出し元: packages/harness/core/src/config/config.ts（`getNoBrowser() || !shouldAttemptBrowserLaunch()`）。
 * - false の場合、呼び出し側はブラウザを開かず URL を表示してユーザーに手動で開いてもらう等の流れになる【推測】。
 * - CI や SSH 先などブラウザが無い環境で起動を試みて失敗・停止するのを防ぐため。
 *
 * @returns True if the tool should attempt to launch a browser.（ブラウザ起動を試みるべきなら true）
 */
export function shouldAttemptBrowserLaunch(): boolean {
  // A list of browser names that indicate we should not attempt to open a
  // web browser for the user.
  // ブラウザを開くべきでないことを示すブラウザ名の一覧（www-browser はテキストブラウザ用の汎用名）。
  const browserBlocklist = ['www-browser'];
  const browserEnv = process.env['BROWSER'];
  if (browserEnv && browserBlocklist.includes(browserEnv)) {
    return false;
  }
  // Common environment variables used in CI/CD or other non-interactive shells.
  // CI/CD などの非対話シェルでよく使われる環境変数。
  if (
    process.env['CI'] ||
    process.env['DEBIAN_FRONTEND'] === 'noninteractive'
  ) {
    return false;
  }

  // The presence of SSH_CONNECTION indicates a remote session.
  // We should not attempt to launch a browser unless a display is explicitly available
  // (checked below for Linux).
  // SSH_CONNECTION があればリモートセッションを意味する。
  // ディスプレイが明示的に使える場合（Linux は下でチェック）を除き、ブラウザ起動は試みない。
  // 【補足】`!!` は値を boolean に変換するイディオム（未設定 → false、空でない文字列 → true）。
  const isSSH = !!process.env['SSH_CONNECTION'];

  // On Linux, the presence of a display server is a strong indicator of a GUI.
  // Linux では、ディスプレイサーバーの存在が GUI の有無を示す強い手がかりになる。
  if (process.platform === 'linux') {
    // These are environment variables that can indicate a running compositor on
    // Linux.
    // Linux で動作中のコンポジター（X11 / Wayland / Mir）を示しうる環境変数。
    const displayVariables = ['DISPLAY', 'WAYLAND_DISPLAY', 'MIR_SOCKET'];
    const hasDisplay = displayVariables.some((v) => !!process.env[v]);
    if (!hasDisplay) {
      return false;
    }
  }

  // If in an SSH session on a non-Linux OS (e.g., macOS), don't launch browser.
  // The Linux case is handled above (it's allowed if DISPLAY is set).
  // Linux 以外の OS（例: macOS）で SSH セッション中ならブラウザを起動しない。
  // Linux の場合は上で処理済み（DISPLAY が設定されていれば許可）。
  if (isSSH && process.platform !== 'linux') {
    return false;
  }

  // For non-Linux OSes, we generally assume a GUI is available
  // unless other signals (like SSH) suggest otherwise.
  // The `open` command's error handling will catch final edge cases.
  // Linux 以外の OS では、SSH などの別の兆候が無い限り、一般に GUI があるとみなす。
  // 残りの例外的なケースは `open` コマンド側のエラー処理で拾う。
  return true;
}
