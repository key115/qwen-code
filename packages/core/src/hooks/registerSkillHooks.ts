/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Skill Hooks Registration
 *
 * Registers hooks from a skill's frontmatter as session-scoped hooks.
 * When a skill is invoked, its hooks are registered for the duration
 * of the session.
 *
 * 日本語
 * スキルのフック登録
 *
 * スキルのフロントマター（SKILL.md 先頭の YAML メタデータ）に書かれたフックを、
 * セッションスコープのフックとして登録する。スキルが呼び出されると、そのフックは
 * セッションが続く間ずっと登録されたままになる。
 */

// 【補足】このファイルの役割: スキル（SkillConfig.hooks）に定義されたフックを
// sessionHooksManager.ts の SessionHooksManager へ登録・解除する薄いアダプター。
// 主な呼び出し元: packages/core/src/tools/skill-utils.ts（スキル起動時に registerSkillHooks を呼ぶ。
// フォルダー信頼のゲートは呼び出し側の責務）。unregisterSkillHooks は index.ts から公開されている。
// 登録されたフックは hookEventHandler.ts がイベント発火時に設定ファイル由来のフックと合わせて実行する。

import { createDebugLogger } from '../utils/debugLogger.js';
import type { SessionHooksManager } from './sessionHooksManager.js';
import type { SkillHooksSettings, SkillConfig } from '../skills/types.js';
import {
  HookType,
  type HookEventName,
  type HookConfig,
  type CommandHookConfig,
  type HttpHookConfig,
} from './types.js';

const debugLogger = createDebugLogger('SKILL_HOOKS');

/**
 * Registers hooks from a skill's configuration as session hooks.
 *
 * Hooks are registered as session-scoped hooks that persist for the duration
 * of the session. If a hook has `once: true` in its configuration, it will be
 * automatically removed after its first successful execution.
 *
 * @param sessionHooksManager - The session hooks manager instance
 * @param sessionId - The current session ID
 * @param skill - The skill configuration containing hooks
 * @returns Number of hooks registered
 *
 * 日本語
 * スキル設定に含まれるフックをセッションフックとして登録する。
 *
 * フックはセッションの間存続するセッションスコープのフックとして登録される。設定に
 * `once: true` があるフックは、最初に成功実行された後で自動的に削除される。
 *
 * 引数: sessionHooksManager = セッションフック管理インスタンス、sessionId = 現在のセッション ID、
 * skill = フックを含むスキル設定。戻り値: 登録したフックの件数。
 *
 * 【注意: 実装との差異】`once` は HTTP フック設定（types.ts）にしか無く、セッションフックを
 * 自動削除する処理も見当たらない。実際は httpHookRunner.ts が実行「前」に実行済みとして記録し、
 * 以後の実行をスキップするだけである（成功・失敗を問わない）。
 *
 * 【補足】処理の流れ:
 *   1. skill.hooks が無ければ 0 を返す。
 *   2. イベント名 → マッチャー → フック の 3 重ループで走査する。
 *   3. 関数型フックは除外し、コマンド型には QWEN_SKILL_ROOT 環境変数を付与する。
 *   4. 同一セッション内で既に同じ内容が登録済みなら重複登録しない（冪等 / idempotent）。
 *   5. プロジェクトレベルのスキルは trustGated として登録する。
 */
export function registerSkillHooks(
  sessionHooksManager: SessionHooksManager,
  sessionId: string,
  skill: SkillConfig,
): number {
  if (!skill.hooks) {
    debugLogger.debug(`Skill '${skill.name}' has no hooks to register`);
    return 0;
  }

  const hooksSettings: SkillHooksSettings = skill.hooks;
  let registeredCount = 0;

  // 【補足】Object.keys() は string[] を返すため、`as HookEventName[]` で型アサーション
  // （Java のキャストに近いが実行時チェックは無い）してイベント名として扱っている。
  for (const eventName of Object.keys(hooksSettings) as HookEventName[]) {
    const matchers = hooksSettings[eventName];
    if (!matchers) continue;

    for (const matcher of matchers) {
      const matcherPattern = matcher.matcher || '';

      for (const hook of matcher.hooks) {
        // Only register command and HTTP hooks (skip function hooks)
        // コマンド型と HTTP 型のフックだけを登録する（関数型フックはスキップ）
        // 【補足】関数型フックは JS 関数そのものなので、YAML フロントマターでは表現できない。
        if (hook.type === HookType.Function) {
          debugLogger.debug(
            'Skipping function hook from skill (not supported in frontmatter)',
          );
          continue;
        }

        // Register the hook with skillRoot for environment variable
        // 環境変数用に skillRoot を付けてフックを登録する
        const hookConfig = prepareHookConfig(
          hook as CommandHookConfig | HttpHookConfig,
          skill.skillRoot,
        );

        // Skip hooks this skill already registered earlier in the session.
        // Unloading a skill body (/unskill, eviction sync) never unregisters
        // its session hooks, so without this dedup every unload/reload cycle
        // would push a duplicate entry and the hook would fire once per cycle.
        //
        // 日本語
        // このスキルがセッション内で既に登録済みのフックはスキップする。
        // スキル本文のアンロード（/unskill や退避の同期）ではセッションフックが解除されないため、
        // この重複排除が無いとアンロード→再ロードのたびに重複エントリが積まれ、
        // フックがサイクル回数分だけ発火してしまう。
        const alreadyRegistered = sessionHooksManager
          .getHooksForEvent(sessionId, eventName)
          .some(
            (entry) =>
              entry.matcher === matcherPattern &&
              entry.skillRoot === skill.skillRoot &&
              hookConfigKey(entry.config) === hookConfigKey(hookConfig),
          );
        if (alreadyRegistered) {
          debugLogger.debug(
            `Hook for ${eventName} with matcher '${matcherPattern}' from skill '${skill.name}' already registered; skipping duplicate`,
          );
          continue;
        }

        // A project skill's hooks are repo-supplied: they register only
        // while the folder is trusted (the caller's gate) and fire only
        // while it still is (the event handler re-checks at fire time).
        //
        // 日本語
        // プロジェクトスキルのフックはリポジトリが供給するもの。フォルダーが信頼されている間だけ
        // 登録され（呼び出し側のゲート）、発火時点でもまだ信頼されている場合にだけ発火する
        // （イベントハンドラーが発火時に再確認する）。
        // 【補足】悪意あるリポジトリが任意コマンドをフックとして実行させるのを防ぐセキュリティ上の措置。
        sessionHooksManager.addSessionHook(
          sessionId,
          eventName,
          matcherPattern,
          hookConfig,
          { skillRoot: skill.skillRoot, trustGated: skill.level === 'project' },
        );

        registeredCount++;
        debugLogger.debug(
          `Registered hook for ${eventName} with matcher '${matcherPattern}' from skill '${skill.name}'`,
        );
      }
    }
  }

  if (registeredCount > 0) {
    debugLogger.info(
      `Registered ${registeredCount} hooks from skill '${skill.name}'`,
    );
  }

  return registeredCount;
}

/**
 * Identity key for dedup: the whole prepared config. Keying on only
 * type + command/url silently drops distinct hooks the frontmatter
 * admits per matcher (same command with different timeout/shell, same
 * URL with different headers) — the second of the pair is skipped even
 * on first registration. Prepared configs from frontmatter carry no
 * functions, so a structural key is stable across reload cycles.
 *
 * 日本語
 * 重複排除用の識別キー。準備済み設定の全体をキーにする。type と command/url だけを
 * キーにすると、フロントマターがマッチャーごとに許している別々のフック（同じコマンドでも
 * timeout/shell が違う、同じ URL でもヘッダーが違う）が黙って落とされ、初回登録ですら
 * 2 つ目がスキップされてしまう。フロントマター由来の準備済み設定は関数を含まないので、
 * 構造的なキー（JSON 文字列化）は再ロードを跨いでも安定している。
 * 【補足】JSON.stringify はプロパティの挿入順に依存するが、同じフロントマターから同じ手順で
 * 生成される設定なら順序も同じになる。
 */
function hookConfigKey(hook: HookConfig): string {
  return `${hook.type}:${JSON.stringify(hook)}`;
}

/**
 * Prepares hook config with skillRoot environment variable.
 *
 * @param hook - The hook configuration
 * @param skillRoot - The skill root directory
 * @returns Prepared hook configuration
 *
 * 日本語
 * skillRoot 環境変数を付けたフック設定を用意する。
 * 引数: hook = フック設定、skillRoot = スキルのルートディレクトリ。戻り値: 準備済みのフック設定。
 * 【補足】コマンド型のときだけ env に QWEN_SKILL_ROOT を追加した新しいオブジェクトを返す
 * （スプレッド構文 `...` によるシャローコピーで元の設定は変更しない）。フックのスクリプトは
 * この環境変数でスキル同梱ファイルの場所を知ることができる。
 */
function prepareHookConfig(
  hook: CommandHookConfig | HttpHookConfig,
  skillRoot?: string,
): CommandHookConfig | HttpHookConfig {
  if (hook.type === 'command' && skillRoot) {
    // Add QWEN_SKILL_ROOT to environment variables
    // 環境変数に QWEN_SKILL_ROOT を追加する
    return {
      ...hook,
      env: {
        ...hook.env,
        QWEN_SKILL_ROOT: skillRoot,
      },
    };
  }

  return hook;
}

/**
 * Unregisters the session hooks a skill registered, identified by the skill's
 * root directory, and returns how many were removed.
 *
 * Removal keys on the root alone, so it still works when the config passed in
 * no longer lists the hooks it registered earlier. A skill without a root
 * directory returns 0, because its hooks cannot be told apart from another
 * skill's. Folder-trust revocation does not go through this: a project
 * skill's hooks are registered trust-gated and re-checked at fire time.
 *
 * @param sessionHooksManager - The session hooks manager instance
 * @param sessionId - The current session ID
 * @param skill - The skill configuration
 * @returns Number of hooks unregistered
 *
 * 日本語
 * スキルが登録したセッションフックを、スキルのルートディレクトリで識別して解除し、
 * 削除した件数を返す。
 *
 * 削除はルートディレクトリだけをキーにするので、渡された設定が以前登録したフックをもう
 * 列挙していなくても機能する。ルートディレクトリを持たないスキルは、そのフックを他のスキルの
 * フックと区別できないため 0 を返す。フォルダー信頼の取り消しはこの関数を経由しない。
 * プロジェクトスキルのフックは信頼ゲート付きで登録され、発火時に再確認されるからである。
 *
 * 引数: sessionHooksManager = セッションフック管理インスタンス、sessionId = 現在のセッション ID、
 * skill = スキル設定。戻り値: 解除したフックの件数。
 */
export function unregisterSkillHooks(
  sessionHooksManager: SessionHooksManager,
  sessionId: string,
  skill: SkillConfig,
): number {
  if (!skill.skillRoot) {
    return 0;
  }

  // Collect the ids first: removeHook splices the stored per-event arrays.
  // 先に ID を集めておく: removeHook はイベントごとに保持している配列を splice で書き換えるため。
  // 【補足】走査中のコレクションを変更すると要素を読み飛ばす恐れがある（Java の
  // ConcurrentModificationException を避ける考え方と同じ）。
  const hookIds = sessionHooksManager
    .getAllSessionHooks(sessionId)
    .filter((entry) => entry.skillRoot === skill.skillRoot)
    .map((entry) => entry.hookId);
  let removed = 0;
  for (const hookId of hookIds) {
    if (sessionHooksManager.removeHook(sessionId, hookId)) {
      removed++;
    }
  }

  if (removed > 0) {
    debugLogger.debug(
      `Unregistered ${removed} hooks from skill '${skill.name}'`,
    );
  }
  return removed;
}
