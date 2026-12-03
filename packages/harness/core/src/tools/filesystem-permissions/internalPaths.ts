/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Internal runtime path exemptions. Locations are supplied by the caller;
 * matching never reads product identity or environment configuration.
 *
 * 日本語
 * 内部ランタイムパスの免除判定。場所（ディレクトリ）は呼び出し元が渡し、
 * 照合処理自体は製品の識別情報や環境設定を一切読まない。
 * 【補足】このファイルの役割: エージェント自身が使う内部ファイル（~/.qwen 配下のスキル・計画・メモリ、
 * プロジェクトの .qwen/settings.json、一時ディレクトリ、タスク出力など）へのアクセスを、
 * 通常のワークスペース外アクセス判定から免除するかどうかを決める述語（true/false を返す関数）群。
 * filesystem.ts の Read/Edit 権限チェック（checkReadableInternalPath / checkEditableInternalPath を使用）
 * から呼ばれる。ctx（InternalPathContext）は internal-path-deps.ts で計算されたパス一式。
 * ctx が空（{}）なら全関数が false を返す＝免除なし（安全側）になる設計。
 */
import { normalize, posix, sep } from 'node:path';
import { getPlatform } from '../../utils/platform.js';
import { windowsPathToPosixPath } from '../../utils/windowsPaths.js';
import type { InternalPathContext } from './internal-path-deps.js';
import { isAutoMemoryPath } from './filesystem-helpers.js';
export type { InternalPathContext } from './internal-path-deps.js';

export const INTERNAL_DIR_NAME = '.qwen';
export const _DIR_SEP = posix.sep;

function toPosixPath(value: string): string {
  return getPlatform() === 'windows' ? windowsPathToPosixPath(value) : value;
}

// 【補足】ディレクトリを「末尾が / で終わる POSIX 形式」にそろえる（前方一致判定用）。
function prefix(dir: string): string {
  return toPosixPath(dir).replace(/\/$/, '') + '/';
}

/** Descendants only, matching the original subtree exemptions. （配下の子孫だけを対象にする。従来のサブツリー免除と同じ挙動） */
// 【補足】dir 自体は含まない。dir が undefined なら常に false。大文字小文字は区別しない。
function under(file: string, dir?: string): boolean {
  return (
    !!dir &&
    toPosixPath(file).toLowerCase().startsWith(prefix(dir).toLowerCase())
  );
}

// 【補足】免除対象のサブディレクトリ・ファイル一覧:
// - GLOBAL_READ_SUBDIRS: ユーザー設定ディレクトリ（~/.qwen）配下で「読み取り」を許可するもの
// - USER_CONFIG_SUBDIRS: ユーザー設定ディレクトリ配下の設定系サブディレクトリ（読み取りのみ）
// - PROJECT_EDITABLE: プロジェクトの .qwen 配下で「編集」も許可するもの（末尾 / はディレクトリ扱い）
// - PROJECT_SETTINGS: プロジェクトの .qwen 配下の設定ファイル（読み取りのみ。勝手に書き換えさせない）
const GLOBAL_READ_SUBDIRS = [
  'plans',
  'skills',
  'agents',
  'policies',
  'extensions',
  'agent-memory',
];
const USER_CONFIG_SUBDIRS = ['skills', 'agents', 'policies', 'extensions'];
const PROJECT_EDITABLE = [
  'todo.md',
  'memory/',
  'agent-memory/',
  'agent-memory-local/',
];
const PROJECT_SETTINGS = ['settings.json', 'settings.local.json'];

// 【補足】~/.qwen/plans 等のサブディレクトリそのもの、またはその配下なら true。
export function isGlobalConfigSubdirReadPath(
  absolutePath: string,
  ctx: InternalPathContext = {},
): boolean {
  if (!ctx.userConfigDir) return false;
  const file = toPosixPath(absolutePath).toLowerCase();
  return GLOBAL_READ_SUBDIRS.some((subdir) => {
    const dir = posix.join(toPosixPath(ctx.userConfigDir!), subdir);
    return file === dir.toLowerCase() || under(absolutePath, dir);
  });
}

// 【補足】プロジェクト設定ディレクトリ（<cwd>/.qwen）からの相対パスを求め、パターンと照合する。
// パターンが / で終わればディレクトリとして前方一致、そうでなければ完全一致。
function matchesProjectInternalPattern(
  absolutePath: string,
  patterns: readonly string[],
  ctx: InternalPathContext,
): boolean {
  if (!under(absolutePath, ctx.projectConfigDir)) return false;
  const relative = toPosixPath(absolutePath)
    .slice(prefix(ctx.projectConfigDir!).length)
    .toLowerCase();
  return patterns.some((pattern) =>
    pattern.endsWith('/') ? relative.startsWith(pattern) : relative === pattern,
  );
}

// 【補足】以下の isXxx 関数は、それぞれ ctx の特定ディレクトリ配下かどうかを判定する。
// `_cwd` 引数は未使用（先頭 `_` は意図的に使わない引数の慣習）。以前は cwd からパスを計算していた
// 名残で、呼び出し側のシグネチャ互換のために残っている【推測】。
export function isProjectInternalPath(
  absolutePath: string,
  _cwd: string,
  ctx: InternalPathContext = {},
): boolean {
  return matchesProjectInternalPattern(
    absolutePath,
    [...PROJECT_EDITABLE, ...PROJECT_SETTINGS],
    ctx,
  );
}

export function isProjectInternalEditablePath(
  absolutePath: string,
  _cwd: string,
  ctx: InternalPathContext = {},
): boolean {
  return matchesProjectInternalPattern(absolutePath, PROJECT_EDITABLE, ctx);
}

export function isProjectDirPath(
  absolutePath: string,
  _cwd: string,
  ctx: InternalPathContext = {},
): boolean {
  return under(absolutePath, ctx.projectStorageDir);
}

export function isProjectTempPath(
  absolutePath: string,
  _cwd: string,
  ctx: InternalPathContext = {},
): boolean {
  return (
    under(absolutePath, ctx.projectTempDir) ||
    under(absolutePath, ctx.realProjectTempDir)
  );
}

export function isIsolatedTaskOutput(
  absolutePath: string,
  _cwd: string,
  ctx: InternalPathContext = {},
): boolean {
  return under(absolutePath, ctx.taskOutputDir);
}

export function isPastedImagePath(
  absolutePath: string,
  _cwd: string,
  ctx: InternalPathContext = {},
): boolean {
  return under(absolutePath, ctx.pastedImageDir);
}

/**
 * Checks whether the path is an inbound-upload landing file under the
 * current session. Requires InternalPathContext.sessionId; missing ctx is
 * conservative-deny.
 *
 * 日本語
 * パスが現在のセッションの受信アップロード（inbound upload）の着地ファイルかを判定する。
 * InternalPathContext.sessionId が必要で、ctx が無ければ保守的に「拒否」（false）とする。
 * 【注意: 実装との差異】実装は ctx.sessionId ではなく ctx.inboundUploadDir（internal-path-deps.ts で
 * セッション ID がある場合のみ設定される）を見ている。InternalPathContext 型にも sessionId は無い。
 */
export function isInboundUploadPath(
  absolutePath: string,
  ctx: InternalPathContext = {},
): boolean {
  return under(absolutePath, ctx.inboundUploadDir);
}

export function isUserConfigPath(
  absolutePath: string,
  ctx: InternalPathContext = {},
): boolean {
  return (
    !!ctx.userConfigDir &&
    USER_CONFIG_SUBDIRS.some((subdir) =>
      under(absolutePath, posix.join(toPosixPath(ctx.userConfigDir!), subdir)),
    )
  );
}

export function isSessionPlanFile(
  absolutePath: string,
  ctx: InternalPathContext = {},
): boolean {
  return (
    under(absolutePath, ctx.plansDir) &&
    toPosixPath(absolutePath).toLowerCase().endsWith('.md')
  );
}

// 【補足】MCP ツールの大きな出力を書き出す一時ディレクトリ（例: qwen-mcp-outputs）を含むパスか。
// 場所が固定でないため、パス中に `/<ディレクトリ名>/` が現れるかで判定している。
export function isMcpToolOutputPath(
  absolutePath: string,
  ctx: InternalPathContext = {},
): boolean {
  return (
    !!ctx.mcpOutputDirName &&
    toPosixPath(absolutePath)
      .toLowerCase()
      .includes('/' + ctx.mcpOutputDirName.toLowerCase() + '/')
  );
}

// 【補足】「読み取り」で免除される内部パスかどうか。上の判定のいずれか 1 つでも true なら true。
// 呼び出し元: filesystem.ts の Read 系権限チェック。
export function checkReadableInternalPath(
  absolutePath: string,
  cwd: string,
  ctx: InternalPathContext = {},
): boolean {
  return (
    isGlobalConfigSubdirReadPath(absolutePath, ctx) ||
    isProjectInternalPath(absolutePath, cwd, ctx) ||
    isProjectDirPath(absolutePath, cwd, ctx) ||
    isProjectTempPath(absolutePath, cwd, ctx) ||
    isIsolatedTaskOutput(absolutePath, cwd, ctx) ||
    isPastedImagePath(absolutePath, cwd, ctx) ||
    isInboundUploadPath(absolutePath, ctx) ||
    isUserConfigPath(absolutePath, ctx) ||
    isSessionPlanFile(absolutePath, ctx) ||
    isAutoMemoryPath(absolutePath, ctx) ||
    isMcpToolOutputPath(absolutePath, ctx)
  );
}

// 【補足】「編集」で免除される内部パスかどうか。読み取りより対象が狭い
// （ユーザー設定のスキル/ポリシーや settings.json は含まない。エージェントが自分の権限設定を
// 書き換えられないようにするため）。呼び出し元: filesystem.ts の Edit 系権限チェック。
export function checkEditableInternalPath(
  absolutePath: string,
  cwd: string,
  ctx: InternalPathContext = {},
): boolean {
  return (
    isProjectInternalEditablePath(absolutePath, cwd, ctx) ||
    isProjectDirPath(absolutePath, cwd, ctx) ||
    isProjectTempPath(absolutePath, cwd, ctx) ||
    isIsolatedTaskOutput(absolutePath, cwd, ctx) ||
    isPastedImagePath(absolutePath, cwd, ctx) ||
    isSessionPlanFile(absolutePath, ctx) ||
    isAutoMemoryPath(absolutePath, ctx) ||
    (ctx.agentMemoryDirs ?? []).some((dir) =>
      normalize(absolutePath).startsWith(normalize(dir) + sep),
    )
  );
}
