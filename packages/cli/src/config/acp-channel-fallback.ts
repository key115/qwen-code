/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Channel fallback for `--acp` launches without an explicit `--channel`.
 *
 * The daemon marks every child it spawns with `QWEN_CODE_SERVE=1` (see
 * `acp-bridge/src/spawnChannel.ts` and
 * `cli/src/serve/channel-worker-supervisor.ts`), so a daemon-spawned
 * `qwen --acp` child reports `channel=daemon` instead of the generic `ACP`.
 * The Tauri desktop shell launches `qwen serve` with `QWEN_CODE_DESKTOP=1`
 * (`packages/desktop/src-tauri/src/runtime.rs`) and daemon children
 * inherit the marker; those sessions report `channel=desktop`, the same
 * client identity the Electron desktop passes explicitly.
 *
 * The Managed Agent's session host is the Hosted Harness daemon
 * (`qwen serve --profile hosted-harness`). It stamps
 * `QWEN_CODE_MANAGED_RUNTIME=1` into its own environment at boot (see
 * `cli/src/serve/run-qwen-serve.ts`), so both its in-process Hosted turns
 * and any `qwen --acp` child it spawns report `channel=managed` instead of
 * `daemon`. The marker is also resolved by `loadCliConfig` for the
 * synthesized per-turn argv the Hosted loop builds, which never passes
 * through `parseArguments`.
 *
 * A `qwen --acp` child cannot otherwise tell it was daemon-spawned: direct
 * ACP integrations (VS Code companion, Electron desktop, third parties)
 * spawn the same command line.
 *
 * 日本語
 * `--channel` を明示せずに `--acp` で起動した場合のチャネルを決める。
 * デーモンは起動するすべての子プロセスに `QWEN_CODE_SERVE=1` を設定する。
 * `acp-bridge/src/spawnChannel.ts` と `cli/src/serve/channel-worker-supervisor.ts` を参照。
 * これにより、デーモンが起動した `qwen --acp` は、汎用の `ACP` ではなく `channel=daemon` と報告する。
 * Tauri のデスクトップシェルは `QWEN_CODE_DESKTOP=1` を指定して `qwen serve` を起動する。
 * デーモンが起動する子プロセスもこの値を引き継ぐ（`packages/desktop/src-tauri/src/runtime.rs`）。
 * セッションは Electron のデスクトップ版が明示するクライアント種別と同じ `channel=desktop` を報告する。
 * Managed Agent のセッションは Hosted Harness デーモン（`qwen serve --profile hosted-harness`）で動作する。
 * このデーモンは起動時に `QWEN_CODE_MANAGED_RUNTIME=1` を自分の環境へ設定する（`cli/src/serve/run-qwen-serve.ts`）。
 * そのため、プロセス内の Hosted ターンと `qwen --acp` の子プロセスはともに、`daemon` ではなく `channel=managed` と報告する。
 * Hosted のループがターンごとに組み立てる引数は `parseArguments` を通らない。その場合も `loadCliConfig` がこのマーカーを判定する。
 * VS Code 拡張、Electron のデスクトップ版、サードパーティーなどの ACP 直接連携も同じコマンド行で起動するため、
 * `qwen --acp` の子プロセスは、マーカーがなければデーモンから起動されたかどうかを判別できない。
 */

export const QWEN_CODE_SERVE_ENV = 'QWEN_CODE_SERVE';
export const QWEN_CODE_DESKTOP_ENV = 'QWEN_CODE_DESKTOP';
export const QWEN_CODE_MANAGED_RUNTIME_ENV = 'QWEN_CODE_MANAGED_RUNTIME';

/**
 * Channel label for transcript exports, resolved once per daemon at boot.
 * The hosted-harness profile gates its public API behind the private managed
 * contract (Managed transcripts export through the control plane), so this
 * label only surfaces on default-profile daemons; resolving it per daemon
 * keeps co-resident daemons from relabeling each other's exports through the
 * shared process.env marker slot.
 *
 * 日本語
 * 会話履歴のエクスポートに使うチャネル名。デーモンごとに起動時に一度だけ決める。
 * hosted-harness プロファイルでは外部から API を直接呼べず、Managed の会話履歴は管理プレーン経由でエクスポートする。
 * このラベルが表示されるのは既定プロファイルのデーモンだけである。プロセス環境内のマーカーは共用するため、デーモンごとに値を確定させ、同じプロセスに同居するデーモンのエクスポート名に影響しないようにする。
 */
export function resolveDaemonExportChannel(
  profile: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (profile === 'hosted-harness') {
    return 'managed';
  }
  if (env[QWEN_CODE_DESKTOP_ENV] === '1') {
    return 'desktop';
  }
  return 'daemon';
}

export function resolveAcpChannelFallback(
  env: NodeJS.ProcessEnv = process.env,
): string {
  // The Managed marker wins: the Hosted Harness is a daemon too, but the
  // Managed Agent deployment is the finer-grained identity.
  //
  // 日本語
  // Managed のマーカーを優先する。Hosted Harness もデーモンだが、
  // Managed Agent として運用されていることの方が細かな区分になる。
  if (env[QWEN_CODE_MANAGED_RUNTIME_ENV] === '1') {
    return 'managed';
  }
  // The desktop marker wins over the serve marker: Tauri sessions are
  // daemon-spawned too, but the launcher identity is the finer-grained
  // signal.
  //
  // 日本語
  // デスクトップのマーカーをデーモンのマーカーより優先する。
  // Tauri のセッションもデーモンから起動するが、
  // デスクトップという起動元の方が種別の判定に適している。
  if (env[QWEN_CODE_DESKTOP_ENV] === '1') {
    return 'desktop';
  }
  if (env[QWEN_CODE_SERVE_ENV] === '1') {
    return 'daemon';
  }
  return 'ACP';
}
