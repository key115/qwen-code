/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 組み込みプラグイン（BuiltinPlugin）群から「ツール権限チェッカー」
// （HostToolChecker）を集めて 1 つの Map にまとめる。呼び出し元は registry.ts の
// BuiltinPluginRegistry コンストラクタで、プラグインの initialize() より前（PermissionManager の構築時）に読まれる。
// 不正な名前・不正なチェッカー・名前の重複はいずれも例外にして起動を失敗させる（設定ミスを早期に検出するため）。
import type { BuiltinPlugin } from './types.js';
import type { HostToolChecker } from '../tools/tool-checkers/rule-precedence.js';
const TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

// 【補足】チェッカー名はツール名と同じ規則（英字で始まり、英数字・_・- のみ）でなければならない。
// `plugin.getToolCheckers?.() ?? []` は「メソッドがあれば呼び、無い／undefined なら空配列」の意味。
export function collectToolCheckers(
  configured: readonly BuiltinPlugin[],
): ReadonlyMap<string, HostToolChecker> {
  const result = new Map<string, HostToolChecker>();
  for (const [index, plugin] of configured.entries()) {
    if (!plugin) {
      throw new Error(`Invalid builtin plugin at index ${index}`);
    }
    for (const [name, checker] of plugin.getToolCheckers?.() ?? []) {
      if (!TOOL_NAME_PATTERN.test(name)) {
        throw new Error(
          `Invalid builtin plugin tool checker name from ${plugin.id}: ${name}`,
        );
      }
      if (!checker || typeof checker.check !== 'function') {
        throw new Error(
          `Invalid builtin plugin tool checker from ${plugin.id}: ${name}`,
        );
      }
      if (result.has(name)) {
        throw new Error(`Duplicate builtin plugin tool checker: ${name}`);
      }
      result.set(name, checker);
    }
  }
  return result;
}
