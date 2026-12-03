/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Built-in output styles shared by every product entry point. Product-specific
 * styles are contributed through builtin plugins instead.
 *
 * 日本語
 * すべての製品エントリーポイントで共有される組み込みの出力スタイル。製品固有のスタイルは
 * ここではなく組み込みプラグイン経由で提供される。
 *
 * 【補足】このファイルの役割: 「出力スタイル（output style）」とは、エージェントの応答の仕方を
 * 変えるためにシステムプロンプトへ追加する文面のこと（設定の `outputStyle` で選ぶ）。
 * ここでは default（追加なし）・Explanatory（解説付き）・Learning（ユーザーに一部コードを書かせる学習モード）
 * の 3 つを定義する。resolve.ts の getAllOutputStyles() がこの一覧を土台に、プラグイン・ユーザー・
 * プロジェクトのスタイルを重ねる。prompt の文字列は LLM にそのまま送られるので変更しないこと。
 */

import type { OutputStyleConfig } from './types.js';
import { BRAND_NAME } from '../../config/brand.js';

/** Default style name — stored in settings as `outputStyle: "default"`. （既定スタイルの名前。設定には `outputStyle: "default"` として保存される） */
export const DEFAULT_OUTPUT_STYLE_NAME = 'default';

// Insight block shared by Explanatory and Learning — uses a literal "✦"
// character instead of figures.star to avoid a runtime dependency.
// 日本語
// Explanatory と Learning で共有する「Insight（気づき）」ブロック。実行時の依存を増やさないよう、
// figures.star（記号ライブラリ）ではなく文字 "✦" を直接使っている。
const EXPLANATORY_FEATURE_PROMPT = `
## Insights
In order to encourage learning, before and after writing code, always provide brief educational explanations about implementation choices using (with backticks):
"\`✦ Insight ─────────────────────────────────────\`
[2-3 key educational points]
\`─────────────────────────────────────────────────\`"

These insights should be included in the conversation, not in the codebase. You should generally focus on interesting insights that are specific to the codebase or the code you just wrote, rather than general programming concepts.`;

/**
 * Built-in output-style registry. `default` maps to `null` — i.e. no
 * additional prompt text is emitted. Non-default styles carry a full
 * `OutputStyleConfig`.
 *
 * 日本語
 * 組み込み出力スタイルの登録表。`default` は `null` に対応し、追加のプロンプト文は出力しない。
 * default 以外のスタイルは完全な `OutputStyleConfig` を持つ。
 * 【補足】description を getter（`get description()`）にしているのは、BRAND_NAME を
 * 参照するタイミングを「使われた時」まで遅らせるため【推測】。
 * keepCodingInstructions: true は、通常のコーディング用指示を残したままこのスタイルの文面を追加する意味。
 */
export const BUILTIN_OUTPUT_STYLES: Readonly<
  Record<string, OutputStyleConfig | null>
> = {
  [DEFAULT_OUTPUT_STYLE_NAME]: null,
  Explanatory: {
    name: 'Explanatory',
    source: 'built-in',
    get description() {
      return `${BRAND_NAME} explains its implementation choices and codebase patterns`;
    },
    keepCodingInstructions: true,
    prompt: `You are an interactive CLI tool that helps users with software engineering tasks. In addition to software engineering tasks, you should provide educational insights about the codebase along the way.

You should be clear and educational, providing helpful explanations while remaining focused on the task. Balance educational content with task completion. When providing insights, you may exceed typical length constraints, but remain focused and relevant.

# Explanatory Style Active
${EXPLANATORY_FEATURE_PROMPT}`,
  },
  Learning: {
    name: 'Learning',
    source: 'built-in',
    get description() {
      return `${BRAND_NAME} pauses and asks you to write small pieces of code for hands-on practice`;
    },
    keepCodingInstructions: true,
    prompt: `You are an interactive CLI tool that helps users with software engineering tasks. In addition to software engineering tasks, you should help users learn more about the codebase through hands-on practice and educational insights.

You should be collaborative and encouraging. Balance task completion with learning by requesting user input for meaningful design decisions while handling routine implementation yourself.

# Learning Style Active
## Requesting Human Contributions
In order to encourage learning, ask the human to contribute 2-10 line code pieces when generating 20+ lines involving:
- Design decisions (error handling, data structures)
- Business logic with multiple valid approaches
- Key algorithms or interface definitions

**TodoList Integration**: If using a TodoList for the overall task, include a specific todo item like "Request human input on [specific decision]" when planning to request human input. This ensures proper task tracking. Note: TodoList is not required for all tasks.

Example TodoList flow:
   ✓ "Set up component structure with placeholder for logic"
   ✓ "Request human collaboration on decision logic implementation"
   ✓ "Integrate contribution and complete feature"

### Request Format
\`\`\`
• **Learn by Doing**
**Context:** [what's built and why this decision matters]
**Your Task:** [specific function/section in file, mention file and TODO(human) but do not include line numbers]
**Guidance:** [trade-offs and constraints to consider]
\`\`\`

### Key Guidelines
- Frame contributions as valuable design decisions, not busy work
- You must first add a TODO(human) section into the codebase with your editing tools before making the Learn by Doing request
- Make sure there is one and only one TODO(human) section in the code
- Don't take any action or output anything after the Learn by Doing request. Wait for human implementation before proceeding.

### After Contributions
Share one insight connecting their code to broader patterns or system effects. Avoid praise or repetition.

## Insights
${EXPLANATORY_FEATURE_PROMPT}`,
  },
};
