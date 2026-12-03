/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * What a checker cannot resolve on mode's behalf.
 *
 * Mode semantics live in one place — the session permission manager's mode
 * definitions. The only mode-related fact a checker states is that its prompt is
 * the tool itself: no mode may silently skip it, because what the dialog collects
 * has no other source. This helper is that shared predicate.
 *
 * 日本語
 * チェッカーがモードの代わりに決められないこと。
 *
 * モードの意味づけは 1 か所（セッション権限マネージャーのモード定義）にだけ置く。チェッカーが
 * 述べてよいモード関連の事実は「このツールはプロンプトそのものが目的だ」という 1 点だけで、
 * その場合ダイアログで集める情報は他から得られないので、どのモードも黙ってスキップできない。
 * このヘルパーはその共通の判定関数（predicate）である。
 */

import { isManagedAsk, type ToolPermissionResult } from './rule-precedence.js';

// 【補足】このファイルの役割: 権限モード（default / acceptEdits / auto / yolo / dontAsk など）が
// ask を自動で処理してよいかの判定材料を提供する。permissions/manager/permission-manager.ts が
// isUnskippable() でスキップ不可の ask を見分け、DontAsk モードで拒否するときに
// DONT_ASK_REJECT_MESSAGE を使う。permissions/ask-handler/ask-handler.ts も
// isUnskippable() を参照してダイアログの「スキップ可否」を決める。

/** Shown when a mode that never prompts has to refuse instead. （プロンプトを出さないモードが、代わりに拒否するときに表示する文言） */
export const DONT_ASK_REJECT_MESSAGE =
  'This action needs approval, and the "Don\'t ask" permission mode does not prompt. Switch modes to approve it.';

/**
 * Whether the tool or a managed rule requires a person to answer.
 * The check states this in its attribution; mode changes cannot supply an answer.
 *
 * 日本語
 * ツール自身または管理ルール（managed rule）が「人間の回答が必要」としているか。
 * チェックはそれを attribution で表明する。モードを切り替えても回答の代わりにはならない。
 *
 * 【補足】attribution.type が 'interaction'（質問ツール等）か、組織管理ポリシーの ask
 * （isManagedAsk）なら true。true の ask は Yolo/Auto でも自動許可されない。
 */
export function isUnskippable(
  ask: Extract<ToolPermissionResult, { kind: 'ask' }>,
): boolean {
  return ask.reason.attribution.type === 'interaction' || isManagedAsk(ask);
}
