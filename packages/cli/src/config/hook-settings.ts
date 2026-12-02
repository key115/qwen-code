/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { MCPServerConfig } from '@qwen-code/qwen-code-core';
import { bundledMem0Hooks } from './mem0-settings.js';

export interface HookSettingsForConfig {
  systemHooks?: Record<string, unknown>;
  userHooks?: Record<string, unknown>;
  projectHooks?: Record<string, unknown>;
  /** Display-only raw workspace block; never feeds execution. （表示専用の未加工のワークスペース設定。実行には使わない。） */
  projectHooksDisplayOnly?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
}

/**
 * Resolves the hook fields handed to `Config`, shared by startup
 * (`loadCliConfig`) and the `/hooks` reload so both apply the same rules:
 * bare and safe mode load no hooks; per-scope hooks are preserved, with the
 * bundled Mem0 confirmation added to system hooks when enabled. The merged
 * `hooks` setting is used only when no per-scope hooks were supplied at all.
 *
 *
 * 日本語
 * `Config` に渡すフックのフィールドを解決する。起動時（`loadCliConfig`）と `/hooks` による
 * 再読み込みの両方で使い、同じ規則を適用する。ベアモードと安全モードではフックを読み込まない。
 * スコープ別のフックを維持し、同梱の Mem0 が有効ならシステムフックに確認処理を追加する。
 * マージ済みの `hooks` は、スコープ別のフックが 1 つも渡されなかった場合だけ使う。
 * @param mergedHooks The merged `hooks` setting.
 *
 * マージ済みの `hooks` 設定。
 * @param separated System, user and project hooks read per scope. Project
 *   hooks are expected to be withheld already when the folder is untrusted.
 *
 * システム、ユーザー、プロジェクトのスコープごとに読み込んだフック。
 *   フォルダーが未信頼の場合、プロジェクトフックはすでに除外されていることを前提とする。
 * @param hooksDisabled True in bare or safe mode.
 *
 * ベアモードまたは安全モードなら true。
 * @param mem0Server The active bundled binding, if present.
 *
 * 同梱の割り当てが有効ならその値。
 */
export function resolveHookSettingsForConfig(
  mergedHooks: Record<string, unknown> | undefined,
  separated:
    | {
        systemHooks?: Record<string, unknown>;
        userHooks?: Record<string, unknown>;
        projectHooks?: Record<string, unknown>;
        projectHooksDisplayOnly?: Record<string, unknown>;
      }
    | undefined,
  hooksDisabled: boolean,
  mem0Server?: MCPServerConfig,
): HookSettingsForConfig {
  if (hooksDisabled) {
    return {
      systemHooks: undefined,
      userHooks: undefined,
      projectHooks: undefined,
      hooks: undefined,
    };
  }
  // The merged `hooks` is a fallback for callers that cannot separate scopes
  // at all. Per-scope data stays in its original scope:
  // falling back per field loaded system hooks under the wrong source (or not
  // at all) and registered every settings hook once under each source.
  //
  // 日本語
  // マージ済みの `hooks` は、呼び出し元がスコープをまったく分離できない場合の代替。
  // スコープ別のデータは元のスコープに保持する。
  // フィールドごとに代替値を使うと、システムフックの出所を誤るか読み込めず、
  // 設定内の全フックが出所ごとに重複登録された。
  if (!separated) {
    return { hooks: mergeMem0Hooks(mergedHooks, mem0Server) };
  }
  return {
    systemHooks: mergeMem0Hooks(separated.systemHooks, mem0Server),
    userHooks: separated.userHooks,
    projectHooks: separated.projectHooks,
    projectHooksDisplayOnly: separated.projectHooksDisplayOnly,
    hooks: undefined,
  };
}

function mergeMem0Hooks(
  hooks: Record<string, unknown> | undefined,
  mem0Server: MCPServerConfig | undefined,
): Record<string, unknown> | undefined {
  const bundled = bundledMem0Hooks(mem0Server);
  if (!bundled) return hooks;
  return {
    ...hooks,
    PreToolUse: [
      ...(Array.isArray(hooks?.['PreToolUse']) ? hooks['PreToolUse'] : []),
      ...(bundled['PreToolUse'] as unknown[]),
    ],
  };
}
