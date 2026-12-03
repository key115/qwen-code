/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プロセス全体で共有する「ツール名 → 権限チェッカー」の表を作る。
// permission-manager.ts の PermissionManager コンストラクタから、main 用と probe 用の 2 種類が作られる。
// - main: 通常のツール呼び出しの判定用
// - probe: 書き込み前の内部読み取りなど、確認ダイアログを出さない判定用（Read を probe-checker に差し替え）
// セッション固有の情報は表に閉じ込めず、判定のたびに ToolCheckContext（ctx）経由で受け取る。
import {
  createToolCheckerMap,
  type ToolCheckerRegistryDeps,
} from '../../tools/tool-checkers/checker-registry.js';
import type { HostToolChecker } from '../../tools/tool-checkers/rule-precedence.js';
import { parseMcpToolName } from '../../mcp/tools/mcp-names.js';
import { createNonInteractiveReadChecker } from './probe-checker.js';
import {
  qwenInternalPathDeps,
  type InternalPathDeps,
} from '../../tools/filesystem-permissions/internal-path-deps.js';
import { READ_FILE_TOOL_NAME } from '../../tools/tool-names.js';
import { getCwd } from '../../utils/Shell.js';

/**
 * 全局 checker 只依赖进程级事实；会话级事实（Skill、MCP 工具视图、技能规则）
 * 由每次判定的 ToolCheckContext 显式传入，表本身不捕获任何会话对象。
 *
 * 日本語
 * グローバルなチェッカーはプロセス単位の事実だけに依存する。セッション単位の事実（スキル、MCP ツールのビュー、
 * スキルのルール）は判定ごとの ToolCheckContext で明示的に渡され、表自体はどのセッションオブジェクトも捕まえない。
 * 【補足】各関数は「ctx.skill があればそれに任せ、なければ ctx.skillRules から判断する」形。
 * `a ?? b` は a が null/undefined のときだけ b を使う演算子（Java の Optional.orElse に近い）。
 */
export function createGlobalCheckerDeps(
  internalPaths: InternalPathDeps = qwenInternalPathDeps,
): ToolCheckerRegistryDeps {
  return {
    internalPaths,
    getShellReadOnlyContext: () => ({ cwd: getCwd() }),
    getSearchCwd: getCwd,
    skill: {
      isAllowedForMainSession: (name, ctx) =>
        ctx.skill?.isAllowedForMainSession(name, ctx) ??
        !(ctx.skillRules?.disabled?.has(name) ?? false),
      isDisabled: (name, ctx) =>
        ctx.skill?.isDisabled(name, ctx) ??
        (ctx.skillRules?.disabled?.has(name) ?? false),
      hasOnlySafeProperties: (name, ctx) =>
        ctx.skill?.hasOnlySafeProperties(name, ctx) ??
        (ctx.skillRules?.safeProperties?.has(name) ?? false),
    },
    mcpCall: {
      isKnownTool: (qualifiedName, ctx) =>
        ctx?.isMcpToolKnown?.(qualifiedName) === true,
      parseQualifiedName: parseMcpToolName,
      getPermissionAliases: (serverName, ctx) =>
        ctx?.getMcpServerPermissionAliases?.(serverName) ?? [serverName],
    },
  };
}

// 【補足】scene='main' なら通常の表、'probe' なら Read のチェッカーを非対話版に差し替えた表を返す。
// pluginCheckers はプラグインが提供する独自チェッカー（同名のツールを上書きする）。
export function createGlobalCheckerMap(
  scene: 'main' | 'probe',
  deps: ToolCheckerRegistryDeps = createGlobalCheckerDeps(),
  pluginCheckers: ReadonlyMap<string, HostToolChecker> = new Map(),
): Map<string, HostToolChecker> {
  const map = createToolCheckerMap(deps, pluginCheckers);
  if (scene === 'probe') {
    // Probe Read historically uses the standard Read checker, even when a
    // plugin overrides Main Read; retain its rule-only wrapper and no hooks.
    // probe の Read は従来から標準の Read チェッカーを使う。プラグインが main の Read を上書きしていても同様。
    // ルールだけを適用するラッパーを維持し、フックは使わない。
    map.set(
      READ_FILE_TOOL_NAME,
      createNonInteractiveReadChecker(deps.internalPaths),
    );
  }
  return map;
}
