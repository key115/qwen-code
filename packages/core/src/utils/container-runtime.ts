/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: コンテナランタイム（Docker / Podman）の `info` コマンドの JSON 出力から、
// ルートレス（rootless）モードで動いているかを判定する。
// ルートレスの場合はコンテナ内の UID/GID がホストと異なる形でマッピングされるため、
// 呼び出し側（packages/core/src/services/container-execution-environment.ts、
// packages/cli/src/utils/container-policy.ts、packages/cli/src/commands/review/lib/sandboxed-exec.ts）が
// ユーザーマッピングを切り替える。例: container-execution-environment.ts はルートレスでなければ
// `--user <uid>:<gid>` を付け、ルートレスなら付けない（ユーザー名前空間がマッピングを担うため）。
// 判定する 3 つの形:
// 1. Docker: SecurityOptions 配列に 'name=rootless' を含む
// 2. Podman（大文字キー）: Host.Security.Rootless === true
// 3. Podman（小文字キー）: host.security.rootless === true
// JSON として解釈できない場合は false（ルートレスではない扱い）。
export function hasRootlessMarker(info: string): boolean {
  try {
    const parsed = JSON.parse(info) as {
      SecurityOptions?: unknown;
      Host?: { Security?: { Rootless?: unknown } };
      host?: { security?: { rootless?: unknown } };
    } | null;
    // Unknown runtime shapes retain the host UID/GID mapping.
    // 未知の形式のランタイム出力では、ホストの UID/GID マッピングをそのまま維持する（= false を返す）。
    // 【補足】`?.` はオプショナルチェーンで、途中が null/undefined なら例外を投げず undefined になる。
    return (
      (Array.isArray(parsed?.SecurityOptions) &&
        parsed.SecurityOptions.includes('name=rootless')) ||
      parsed?.Host?.Security?.Rootless === true ||
      parsed?.host?.security?.rootless === true
    );
  } catch {
    return false;
  }
}
