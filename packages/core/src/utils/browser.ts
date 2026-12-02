/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OAuth 認証などでブラウザを自動起動してよい環境かを判定する。
// CI・SSH 越し・GUI の無い Linux などではブラウザを開けないため、代わりに URL を表示して
// ユーザーに手動で開いてもらう経路へ切り替える判断材料になる。
// 主な呼び出し元: packages/core/src/config/config.ts、packages/core/src/utils/secure-browser-launcher.ts。

// 【補足】ブラウザとして起動してはいけないコマンド名。Debian 系の www-browser はテキストブラウザ
// （lynx 等）に解決されることが多く、ターミナルを占有してしまうため除外している【推測】。
const browserBlocklist = ['www-browser'];

// 【補足】コマンド文字列（パス付きでも可）の末尾のファイル名がブロックリストにあるかを判定する。
// Windows の区切り文字 `\` を `/` に置換してから最後の要素を取り出す。
export function isBrowserCommandBlocked(command: string): boolean {
  const commandName = command.replace(/\\/g, '/').split('/').pop();
  return !!commandName && browserBlocklist.includes(commandName);
}

type BrowserLaunchEnvironmentOptions = {
  ignoreBrowserBlocklist?: boolean;
};

/**
 * Determines if we should attempt to launch a browser for authentication
 * based on the user's environment.
 *
 * This is an adaptation of the logic from the Google Cloud SDK.
 *
 * 日本語
 * ユーザーの環境から判断して、認証のためにブラウザ起動を試みるべきかを決める。
 * これは Google Cloud SDK のロジックを移植したもの。
 *
 * 【補足】判定順:
 * 1. 環境変数 BROWSER の先頭コマンドがブロックリスト対象なら false（Windows 以外、無視オプションなし時）。
 * 2. CI / 非対話シェル（DEBIAN_FRONTEND=noninteractive）なら false。
 * 3. Linux でディスプレイ系の環境変数が無ければ false。
 * 4. Linux 以外で SSH 接続中なら false。
 * 5. それ以外は true。
 * @returns True if the tool should attempt to launch a browser. （ブラウザ起動を試みるべきなら true。）
 */
export function shouldAttemptBrowserLaunch(
  options: BrowserLaunchEnvironmentOptions = {},
): boolean {
  const browserEnv = process.env['BROWSER']?.trim();
  const browserCommand = browserEnv?.match(/^\S+/)?.[0];
  if (
    !options.ignoreBrowserBlocklist &&
    process.platform !== 'win32' &&
    browserCommand &&
    isBrowserCommandBlocked(browserCommand)
  ) {
    return false;
  }
  // Common environment variables used in CI/CD or other non-interactive shells.
  // CI/CD やその他の非対話シェルでよく使われる環境変数。
  if (
    process.env['CI'] ||
    process.env['DEBIAN_FRONTEND'] === 'noninteractive'
  ) {
    return false;
  }

  // The presence of SSH_CONNECTION indicates a remote session.
  // We should not attempt to launch a browser unless a display is explicitly available
  // (checked below for Linux).
  //
  // 日本語
  // SSH_CONNECTION が存在すればリモートセッションである。
  // ディスプレイが明示的に利用可能でない限り（Linux では下でチェックする）ブラウザ起動は試みない。
  const isSSH = !!process.env['SSH_CONNECTION'];

  // On Linux, the presence of a display server is a strong indicator of a GUI.
  // Linux では、ディスプレイサーバーの存在が GUI 環境であることの強い手がかりになる。
  if (process.platform === 'linux') {
    // These are environment variables that can indicate a running compositor on
    // Linux.
    // 日本語: これらは Linux で稼働中のコンポジター（X11 / Wayland / Mir）を示しうる環境変数。
    const displayVariables = ['DISPLAY', 'WAYLAND_DISPLAY', 'MIR_SOCKET'];
    const hasDisplay = displayVariables.some((v) => !!process.env[v]);
    if (!hasDisplay) {
      return false;
    }
  }

  // If in an SSH session on a non-Linux OS (e.g., macOS), don't launch browser.
  // The Linux case is handled above (it's allowed if DISPLAY is set).
  //
  // 日本語
  // Linux 以外の OS（例: macOS）で SSH セッション中ならブラウザを起動しない。
  // Linux の場合は上で処理済み（DISPLAY が設定されていれば許可）。
  if (isSSH && process.platform !== 'linux') {
    return false;
  }

  // For non-Linux OSes, we generally assume a GUI is available
  // unless other signals (like SSH) suggest otherwise.
  // The `open` command's error handling will catch final edge cases.
  //
  // 日本語
  // Linux 以外の OS では、SSH などの他のシグナルが無い限り GUI が利用可能だと概ね仮定する。
  // 最終的なエッジケースは `open` コマンド側のエラーハンドリングが拾う。
  return true;
}
