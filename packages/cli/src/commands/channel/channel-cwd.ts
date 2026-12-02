/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: チャネル設定の cwd（エージェントが作業するディレクトリ）を絶対パスに解決する。
// 呼び出し元: config-utils.ts の parseChannelConfig()、packages/cli/src/serve/channel-management-service.ts、
// packages/cli/src/serve/channel-workspace-grouping.ts。CLI 起動時とデーモン（qwen serve）側で
// 同じ規則で解決しないと、同一チャネルが別ワークスペース扱いになってしまうため共通化している。
import * as path from 'node:path';
import { resolvePath } from '@qwen-code/channel-base';

// 【補足】"~"、"~/..."、"~\..."（Windows の区切り文字）をホームディレクトリ相対とみなす。
function isHomeRelative(value: string): boolean {
  return value === '~' || value.startsWith('~/') || value.startsWith('~\\');
}

// 【補足】解決規則:
//   1. rawCwd 未指定 → defaultCwd（通常は設定ファイルのあるワークスペース）を正規化して使う
//   2. "~" 始まり → ホームディレクトリ基準で展開（resolvePath がチルダ展開する）
//   3. それ以外 → defaultCwd 基準の相対パスとして path.resolve（絶対パスならそのまま）
// プロセスのカレントディレクトリではなく defaultCwd を基準にするのは、デーモンなど
// 起動場所が異なるプロセスからでも同じ結果にするため。
export function resolveChannelCwd(
  rawCwd: string | undefined,
  defaultCwd: string,
): string {
  if (!rawCwd) return resolvePath(defaultCwd);
  if (isHomeRelative(rawCwd)) return resolvePath(rawCwd);
  return path.resolve(defaultCwd, rawCwd);
}
