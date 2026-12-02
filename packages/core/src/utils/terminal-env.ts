/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * WSL detection shared by the CLI's terminal-sensitive paths (the redraw
 * optimizer skip and the voice preflight).
 *
 * `ripgrepUtils.wslTimeout()` deliberately uses a narrower check (`platform ===
 * 'linux' && WSL_INTEROP` only); do not widen it to this marker set, which
 * would lengthen the ripgrep timeout for every WSL process.
 *
 * 日本語
 * CLI のうちターミナル挙動に敏感な処理（再描画最適化のスキップと音声入力の事前チェック）で共有する WSL 検出。
 *
 * `ripgrepUtils.wslTimeout()` は意図的により狭い判定（`platform === 'linux' && WSL_INTEROP` のみ）を
 * 使っている。そちらをこのマーカー集合に広げてはならない。そうすると、すべての WSL プロセスで
 * ripgrep のタイムアウトが長くなってしまう。
 *
 * 【補足】このファイルの役割: WSL（Windows Subsystem for Linux）上で動いているかを環境変数から判定する。
 * 呼び出し元: packages/cli/src/ui/utils/terminalRedrawOptimizer.ts、packages/cli/src/ui/voice/voice-availability.ts。
 * env を引数で受け取るのはテストで任意の環境変数を渡せるようにするため【推測】。
 */

/** Whether the process is running inside Windows Subsystem for Linux. （プロセスが WSL 内で動作しているかどうか） */
export function isWsl(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env['WSL_DISTRO_NAME'] || env['WSL_INTEROP']);
}
