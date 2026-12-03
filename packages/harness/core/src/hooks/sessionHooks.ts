/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  HookEventName,
  isHookEventName,
  type HookConfig,
} from './types.js';
import type { HookSystem } from './hookSystem.js';
import { runLogger } from '../utils/runLogger.js';

// 【補足】このファイルの役割: サブエージェント定義やスキル（Skill）の Markdown 先頭にある
// frontmatter（YAML ヘッダー）に書かれた `hooks:` を、そのエージェント実行中だけ有効な
// 「セッションスコープのフック」として HookSystem に登録・解除する。
// 主な呼び出し元:
//   - agents/run-agent.ts（サブエージェント起動時に登録し、finally で clearFrontmatterHooks）
//   - skills/inlineSkillActivation.ts（スキル有効化時に fromSkill=true で登録）
// 設定ファイル（settings.json）由来のグローバルなフックとは別管理で、agentId 単位で
// まとめて消せるのがポイント。

/**
 * Register per-agent frontmatter hooks as session-scoped hooks.
 *
 * When `isAgent` is true and the frontmatter defines a `Stop` hook, it is
 * remapped to `SubagentStop` so it fires when the subagent finishes rather
 * than when the main session stops.
 *
 * The `once` flag is only honored for skill frontmatter hooks. When
 * `fromSkill` is false (agent frontmatter), `once` is stripped from configs
 * before registration so the downstream registry never sees it.
 *
 * 日本語
 * エージェントごとの frontmatter フックを、セッションスコープのフックとして登録する。
 *
 * `isAgent` が true で frontmatter に `Stop` フックがある場合は `SubagentStop` に読み替える。
 * こうしないと「メインセッションの停止時」に発火してしまい、サブエージェント終了時に
 * 発火させたいという定義者の意図とずれるため。
 *
 * `once`（1 回だけ実行）フラグはスキルの frontmatter フックでのみ有効。`fromSkill` が
 * false（エージェントの frontmatter）のときは登録前に `once` を取り除き、
 * 下流のレジストリ（registry）にそもそも見せないようにする。
 *
 * 【補足】処理の流れ:
 *   1. hooks のキー（イベント名）を isHookEventName() で検証し、未知のものは警告して無視
 *   2. サブエージェントなら Stop → SubagentStop に読み替え
 *   3. 各 matcher（{ matcher?: string, hooks: HookConfig[] }）の形をチェック
 *   4. HookConfig を 1 つずつ hookSystem.registerSessionHook() に渡す
 *
 * @param hookSystem The HookSystem proxy (avoids exposing the registry).（HookSystem の窓口。レジストリ本体を直接触らせないため）
 * @param agentId   Unique identifier for the agent session.（エージェントセッションの一意な ID。解除時のキーにもなる）
 * @param hooks     The parsed `hooks` record from agent frontmatter.（frontmatter から読み取った `hooks` オブジェクト。スキーマ未検証なので unknown 扱い）
 * @param isAgent   Whether this is a subagent (true) or the main session (false).（サブエージェントなら true、メインセッションなら false）
 * @param fromSkill Whether the hooks originate from a skill frontmatter.（スキルの frontmatter 由来かどうか。既定値 false）
 */
export function registerFrontmatterHooks(
  hookSystem: HookSystem,
  agentId: string,
  hooks: Record<string, unknown>,
  isAgent: boolean,
  fromSkill: boolean = false,
): void {
  let registeredCount = 0;

  for (const eventName of Object.keys(hooks)) {
    // Validate against the global HOOK_EVENTS source of truth. Unknown keys
    // are warned about (not silently dropped) because skill hooks reach this
    // point as a raw frontmatter record without a schema-validation layer.
    //
    // 日本語
    // グローバルな HOOK_EVENTS（正となるイベント一覧）と照合する。未知のキーは黙って捨てずに
    // 警告を出す。スキルのフックはスキーマ検証を通らない生の frontmatter のままここに届くため、
    // タイプミス（例: "PreToolUSE"）に利用者が気づけるようにしている。
    // 【補足】isHookEventName() は型ガード（戻り値が `x is HookEventName`）なので、
    // この if を抜けた後の eventName は string ではなく HookEventName 型として扱われる。
    if (!isHookEventName(eventName)) {
      runLogger.warn(
        `Ignoring unknown frontmatter hook event "${eventName}" for agent "${agentId}"`,
      );
      continue;
    }

    // Remap Stop → SubagentStop for subagents
    // サブエージェントの場合は Stop を SubagentStop に読み替える
    let targetEvent: HookEventName = eventName;
    if (isAgent && eventName === 'Stop') {
      targetEvent = HookEventName.SubagentStop;
    }

    const matchers = hooks[eventName];
    if (!Array.isArray(matchers)) {
      runLogger.warn(
        `Frontmatter hook "${eventName}" for agent "${agentId}" is not an array. Skipping.`,
      );
      continue;
    }

    for (const matcher of matchers) {
      if (
        !matcher ||
        typeof matcher !== 'object' ||
        !Array.isArray(matcher.hooks)
      ) {
        runLogger.warn(
          `Invalid matcher in frontmatter hook "${eventName}" for agent "${agentId}". Skipping.`,
        );
        continue;
      }

      for (let hookConfig of matcher.hooks as HookConfig[]) {
        // `once` is only honored for skill frontmatter; strip it for agents.
        // Clone to avoid mutating the shared frontmatter parse result.
        //
        // 日本語
        // `once` はスキルの frontmatter でのみ有効なので、エージェントでは取り除く。
        // frontmatter のパース結果は共有されているため、直接書き換えずコピーを作る。
        // 【補足】`const { once: _, ...rest } = obj` は分割代入（destructuring）+ 残余プロパティで、
        // 「once 以外のプロパティだけを持つ新しいオブジェクト」を作る TS/JS の定番イディオム。
        // Java でいえば Map をコピーしてから remove("once") するのに相当する。
        if (!fromSkill && 'once' in hookConfig) {
          const { once: _, ...rest } = hookConfig as unknown as Record<
            string,
            unknown
          >;
          hookConfig = rest as unknown as HookConfig;
        }
        hookSystem.registerSessionHook(agentId, hookConfig, targetEvent, {
          matcher: matcher.matcher as string | undefined,
        });
        registeredCount++;
      }
    }
  }

  if (registeredCount > 0) {
    runLogger.debug(
      `Registered ${registeredCount} frontmatter hook(s) for agent "${agentId}"`,
    );
  }
}

/**
 * Clear all session-scoped frontmatter hooks for the given agent.
 * Should be called in the agent's finally block.
 *
 * 日本語
 * 指定エージェントのセッションスコープ frontmatter フックをすべて解除する。
 * エージェント実行の finally ブロックで呼ぶこと（例外終了時でもフックが残らないようにするため）。
 * 【補足】解除し忘れると、エージェント終了後も別の処理でそのフックが発火し続けてしまう。
 */
export function clearFrontmatterHooks(
  hookSystem: HookSystem,
  agentId: string,
): void {
  hookSystem.clearSessionHooks(agentId);
}
