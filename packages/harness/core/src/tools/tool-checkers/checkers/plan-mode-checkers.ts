/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission checks for entering and exiting plan mode.
 *
 * Plan entry is a mode change the user should see: asks once, and the prompt
 * offers to allow the tool from then on. (A mode that never prompts refuses
 * the entry instead — the mode layer carries that message.)
 *
 * Plan exit is a review: the prompt is the feature, nothing is offered to
 * remember, and only a deny rule can stop the call.
 *
 * 日本語
 * plan モード（計画だけを立て、実際の変更はしないモード）への移行・終了の権限チェック。
 *
 * plan モードへの移行はユーザーが目にすべきモード変更: 一度確認を求め、プロンプトでは以後この
 * ツールを許可する選択肢を提案する。（確認を出さないモードでは代わりに移行を拒否し、その
 * メッセージはモード層が持つ。）
 *
 * plan モードの終了はレビュー: プロンプトそのものが機能であり、記憶する選択肢は出さず、
 * 呼び出しを止められるのは deny ルールだけ。
 *
 * 【補足】このファイルの役割: EnterPlanMode / ExitPlanMode 用のチェッカーを rule-precedence.ts の
 * 定型チェッカーで作る。checker-registry.ts で登録される。
 */

import {
  alwaysAskChecker,
  askWithSelfAllowChecker,
  type HostToolChecker,
} from '../rule-precedence.js';

export function createEnterPlanModeToolChecker(
  toolName: string,
): HostToolChecker {
  // unskippable：进入 plan 模式是用户要看到的模式变化，任何模式都要弹窗。
  // unskippable: plan モードへの移行はユーザーが目にすべきモード変化なので、どのモードでも確認を出す。
  return askWithSelfAllowChecker(
    toolName,
    'Allow entering plan mode?',
    'enter_plan_mode.no_rule.ask',
    { unskippable: true },
  );
}

export function createExitPlanModeToolChecker(
  toolName: string,
): HostToolChecker {
  return alwaysAskChecker(toolName, 'Review the plan before leaving plan mode.');
}
