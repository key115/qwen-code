/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Permission check for asking the user a question.
 *
 * Always asks — that is the tool — and hands the dialog a projection of the
 * input rather than the input itself, because a model that pre-fills `answers`
 * or `annotations` must not have them displayed as though the user had chosen
 * them.
 *
 * 日本語
 * ユーザーに質問するツールの権限チェック。
 *
 * 常に ask を返す（それがこのツールの機能そのもの）。またダイアログには入力そのものではなく
 * 入力の射影（必要部分だけ）を渡す。モデルが `answers` や `annotations` を事前に埋めてきた場合、
 * それをユーザーが選んだかのように表示してはならないため。
 */

import type {
  HostToolChecker,
  ToolPermissionResult,
} from '../rule-precedence.js';

// 【補足】このファイルの役割: AskUser ツールのチェッカー。checker-registry.ts で登録される。
// rule-precedence.ts の alwaysAskChecker() を使わず自前で書いているのは、extra.promptInput に
// questions と metadata だけを詰め、answers 等のモデル入力を表示側に渡さないため。
// このチェッカー自身はルールを見ないが、外側の withToolLevelRules() がツールレベルのルールを適用する
// （deny ルールがあれば質問自体が拒否される）。
export function createAskUserToolChecker(toolName: string): HostToolChecker {
  return {
    check(input: Record<string, unknown>): ToolPermissionResult {
      const { questions, metadata } = input;
      return {
        kind: 'ask',
        reason: {
          message: 'Answer questions?',
          attribution: {
            type: 'interaction',
            reason: 'the prompt is what this tool does',
          },
          decisionPoint: `${toolName}.interaction.ask`,
        },
        extra: {
          promptInput: {
            questions,
            ...(metadata === undefined ? {} : { metadata }),
          },
        },
      };
    },
  };
}
