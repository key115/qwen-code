/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Connecting the host's PermissionRequest hook to the ask-handler bridge.
 *
 * The bridge (`withPermissionRequestHook`) is deliberately decoupled from the hook
 * system: it only needs a `getVerdict` function. This file is the one place that
 * knows both sides — it fires the host hook and translates its output class into
 * the structural verdict the bridge consumes. Keeping the translation here means the
 * ask-handler never imports the hooks module, so the layering stays one-directional.
 *
 * 日本語
 * ホストの PermissionRequest フックを ask-handler のブリッジにつなぐ。
 *
 * ブリッジ（`withPermissionRequestHook`）はあえてフックシステムから切り離されており、
 * 必要なのは `getVerdict` 関数だけ。このファイルは両側を知る唯一の場所 — ホストのフックを発火し、
 * その出力クラスをブリッジが消費する構造的な判定（verdict）に変換する。変換をここに置くことで
 * ask-handler は hooks モジュールを一切 import せず、層構造が一方向に保たれる。
 *
 * 【補足】このファイルの役割: cli/src/thread-manager/thread-session/host/sessionPermissionChannel.ts が
 * createPermissionRequestHookBridge(config) でブリッジを作り、withPermissionRequestHook(Handler) に渡す。
 * permissionPromptNotifier は ask-handler の onPromptShown に渡され、確認ダイアログ表示時の通知フックを発火する。
 * 「PermissionRequest フック」= ユーザーが settings に設定する外部スクリプトで、権限確認を自動で許可/拒否できる。
 */

import type { Config } from '../../config/config.js';
import {
  NotificationType,
  PermissionRequestHookOutput,
} from '../../hooks/types.js';
import type { PermissionSuggestion } from '../../hooks/types.js';
import type { PermissionUpdate } from '../../tools/tool-checkers/checker-reasons.js';
import type {
  PermissionRequestHookBridge,
  PermissionRequestHookVerdict,
} from './ask-handler.js';
import type { AskPrompt } from './ask-handler.js';

/**
 * Convert prompt updates into the hook system's suggestion shape.
 *
 * The hook must receive the same suggestions the prompt was built from,
 * including the `ruleContent ?? ''` normalization.
 *
 * 日本語
 * プロンプト用の更新提案を、フックシステムの suggestion 形式に変換する。
 *
 * フックはプロンプトの元になったのと同じ提案を受け取らなければならない。
 * `ruleContent ?? ''`（未定義なら空文字）の正規化も含めて同じにする。
 * 【補足】update.type ごとに必要なフィールドだけを写す（ルール系 / モード設定 / ディレクトリ系）。
 */
function permissionUpdatesToHookSuggestions(
  updates: PermissionUpdate[] | undefined,
): PermissionSuggestion[] | undefined {
  if (!updates || updates.length === 0) {
    return undefined;
  }
  return updates.map((update): PermissionSuggestion => {
    const suggestion: PermissionSuggestion = { type: update.type };
    if (
      update.type === 'addRules' ||
      update.type === 'replaceRules' ||
      update.type === 'removeRules'
    ) {
      suggestion.rules = update.rules.map((rule) => ({
        toolName: rule.toolName,
        ruleContent: rule.ruleContent ?? '',
      }));
      suggestion.behavior = update.behavior;
      suggestion.destination = update.destination;
    }
    if (update.type === 'setMode') {
      suggestion.mode = update.mode;
      suggestion.destination = update.destination;
    }
    if (
      update.type === 'addDirectories' ||
      update.type === 'removeDirectories'
    ) {
      suggestion.directories = update.directories;
      suggestion.destination = update.destination;
    }
    return suggestion;
  });
}

/**
 * Build a bridge from a live Config.
 *
 * The session permission module may not exist yet when a channel installs its
 * ask handler (the TUI builds its queue before the session is initialised), so
 * the bridge reads it lazily: a verdict can only be applied during a live
 * check, by which time the module exists.
 *
 * 日本語
 * 実行中の Config からブリッジを作る。
 *
 * チャネルが ask ハンドラーを設置する時点では、セッションの権限モジュールがまだ存在しないことがある
 * （TUI はセッション初期化前にキューを作る）。そのためブリッジは遅延して読む: 判定が適用されるのは
 * 実際のチェック中だけで、その頃にはモジュールが存在している。
 * 【補足】`get permission() {...}` はゲッター（getter）。プロパティを読むたびに関数が実行されるので、
 * 作成時ではなく使用時の最新値を返せる（Java の getPermission() を毎回呼ぶのと同等）。
 */
export function createPermissionRequestHookBridge(
  config: Config,
): PermissionRequestHookBridge {
  return {
    get permission() {
      const permission = config.permission;
      if (!permission) {
        throw new Error('Session permission module is not ready');
      }
      return permission;
    },
    get askFacts() {
      return config.permissionAskChannel.askFacts;
    },
    get settingsWriter() {
      return config.permission?.getSettingsWriter?.();
    },
    onModeChange: (mode) => config.setPermissionMode(mode, { trigger: 'hook' }),
    // A deny that asks to interrupt stops the turn through the session's slot,
    // which is where a host whose bridge predates its AbortController publishes
    // one. Optional-chained like the reads above: a stub Config has no slot.
    // A channel holding its controller already overrides this.
    // 割り込みを求める deny は、セッションのスロット経由でターンを止める。ブリッジが AbortController より
    // 先に作られるホストは、そのスロットに controller を公開する。上の読み取りと同様に ?. を使う:
    // スタブの Config にはスロットがない。自前の controller を持つチャネルはこれを上書きする。
    onInterrupt: () => config.invokeTurnInterrupt?.(),

    async getVerdict({ toolName, input, suggestions, signal }) {
      // Optional chaining: a host without a hook system (or a test stub without
      // one) yields no verdict rather than throwing.
      // オプショナルチェーン: フックシステムのないホスト（またはそれのないテストスタブ）は、
      // 例外を投げる代わりに判定なし（undefined）を返す。
      // 【補足】`config.getHookSystem?.()` はメソッド自体が存在しなければ undefined を返す呼び出し方。
      const hookSystem = config.getHookSystem?.();
      if (!hookSystem) {
        return undefined;
      }

      const result = await hookSystem.firePermissionRequestEvent(
        toolName,
        input,
        permissionUpdatesToHookSuggestions(suggestions),
        signal,
        config.getModel?.(),
      );

      // 【補足】フックの最終出力が PermissionRequest 用の出力クラスで、かつ decision を持つ場合だけ判定とみなす。
      // それ以外（フック未設定・出力なし・判断保留）はすべて undefined＝「意見なし」→ 通常のプロンプト表示へ。
      const output = result?.finalOutput;
      if (!(output instanceof PermissionRequestHookOutput)) {
        return undefined;
      }

      const decision = output.getDecision();
      if (!decision) {
        return undefined;
      }

      const verdict: PermissionRequestHookVerdict = {
        behavior: decision.behavior,
      };
      const updatedInput = output.getUpdatedInput();
      if (updatedInput) {
        verdict.updatedInput = updatedInput;
      }
      const updatedPermissions = output.getUpdatedPermissions();
      if (updatedPermissions) {
        verdict.updatedPermissions = updatedPermissions as PermissionUpdate[];
      }
      if (decision.message !== undefined) {
        verdict.message = decision.message;
      }
      if (decision.interrupt) {
        verdict.interrupt = true;
      }
      return verdict;
    },
  };
}

/**
 * Notify the `Notification/permission_prompt` event when a prompt is shown.
 * Fire-and-forget: the event never settles the ask.
 *
 * 日本語
 * プロンプトが表示されたときに `Notification/permission_prompt` イベントを通知する。
 * 投げっぱなし（fire-and-forget）: このイベントが ask を決着させることはない。
 * 【補足】例: ユーザーがデスクトップ通知を出すフックを登録しておき、確認待ちに気付けるようにする用途。
 */
export function permissionPromptNotifier(
  config: Config,
): (prompt: AskPrompt) => void {
  return (prompt) => {
    const hookSystem = config.getHookSystem?.();
    if (!hookSystem) {
      return;
    }
    void hookSystem.fireNotificationEvent(
      NotificationType.PermissionPrompt,
      `Tool ${prompt.toolName} requires confirmation`,
      {
        toolName: prompt.toolName,
        toolUseId: prompt.toolUseId,
        input: prompt.input,
        message: prompt.reason.message,
      },
    );
  };
}
