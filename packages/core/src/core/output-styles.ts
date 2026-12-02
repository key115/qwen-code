/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「出力スタイル（output style）」の型定義と組み込みスタイル 4 種
// （Concise / Proactive / Explanatory / Learning）のプロンプト本文、およびスタイルをシステム
// プロンプトへ適用・ターンごとのリマインダーを生成するヘルパーを提供する。出力スタイルは、
// LLM の応答の書き方（簡潔さ・自律性・解説の有無など）を切り替えるためにシステムプロンプト末尾へ
// 追記されるセクション。
// 主な呼び出し元: ./prompts.ts（getCoreSystemPrompt 系で applyOutputStyle / resolveEffectiveOutputStyle）、
// ./client.ts（getOutputStyleTurnReminder でターンごとの system-reminder）、./output-style-files.ts
// （ファイル由来スタイルの読み込み）、agents/arena/ArenaManager.ts。
import type { SystemPromptInteractionMode } from './prompts.js';

/**
 * Where an output style came from. Only `built-in` is populated today; the
 * remaining sources exist so that user/project markdown files and extension
 * bundles can be registered later without changing the consumer contract.
 *
 * 日本語
 * 出力スタイルの出所。現時点で値が入るのは `built-in` だけで、残りの出所は、ユーザー/プロジェクトの
 * Markdown ファイルや拡張機能のバンドルを、利用側の契約を変えずに後から登録できるよう用意されている。
 * 【補足】【注意: 実装との差異】現在は output-style-files.ts により 'user' / 'project' も実際に
 * 使われている（'extension' は未使用と思われる【推測】）。
 */
export type OutputStyleSource = 'built-in' | 'user' | 'project' | 'extension';

// 【補足】1 つの出力スタイルの定義。組み込みは下の定数、ファイル由来は parseOutputStyleFile() が生成する。
export interface OutputStyleDefinition {
  /** Display name, and the identifier used to select the style. （表示名であり、スタイル選択時の識別子でもある） */
  name: string;
  source: OutputStyleSource;
  /** One line shown in the style picker. （スタイルピッカーに表示される 1 行の説明） */
  description: string;
  /**
   * `false` omits exactly one section of the base prompt — the
   * software-engineering workflow guidance — for a style whose work is not
   * coding. Identity, mandates, safety rules, tool guidance and tone are kept
   * either way; a style never switches those off.
   *
   * 日本語
   * `false` にすると、作業がコーディングではないスタイル向けに、ベースプロンプトのセクションを
   * ちょうど 1 つ（ソフトウェアエンジニアリングのワークフロー指針）だけ省く。アイデンティティ、
   * 必須事項（mandates）、安全規則、ツール指針、口調はどちらの場合も残り、スタイルがそれらを
   * 無効にすることは決してない。
   */
  keepCodingInstructions: boolean;
  /** The style section itself, rendered under the `# Output Style: <name>` heading. （スタイルのセクション本体。`# Output Style: <name>` 見出しの下に描画される） */
  prompt: string;
  /**
   * Overrides the generic wording of the per-turn reminder. Every active style
   * is reminded each turn; this only replaces
   * `DEFAULT_OUTPUT_STYLE_TURN_REMINDER` with something style-specific.
   *
   * 日本語
   * ターンごとのリマインダーの汎用文言を上書きする。有効なスタイルはすべて毎ターン念押しされる。
   * これは `DEFAULT_OUTPUT_STYLE_TURN_REMINDER` をスタイル固有の文言に置き換えるだけである。
   */
  turnReminder?: string;
}

/** Generic reminder wording for a style that does not supply its own. （独自の文言を持たないスタイル向けの汎用リマインダー文言） */
export const DEFAULT_OUTPUT_STYLE_TURN_REMINDER =
  'Remember to follow the specific guidelines for this style.';

// 【補足】以下 4 つが組み込みスタイル。prompt のテンプレートリテラルは LLM に送られる英語の
// 指示文そのもの（変更不可）。概要:
// - Concise: 前置き・経過説明・締めの要約を省き、結論から簡潔に答える
// - Proactive: 確認より仮定を明示して即座に作業を始める（ただし危険操作の確認は維持）
// - Explanatory: 作業と並行して、実装上の選択やコードベースのパターンを「Insight」として解説する
// - Learning: 設計判断を含む小さなコード片をユーザーに書かせ（TODO(human)）、返答を待つ
const CONCISE: OutputStyleDefinition = {
  name: 'Concise',
  source: 'built-in',
  description:
    'Answers first, with no preamble, narration, or closing recap — the work stays as thorough as ever',
  keepCodingInstructions: true,
  turnReminder:
    'Be concise: answer first, cut the narration, keep only what the user needs.',
  prompt: `The user has chosen brevity over narration.

- **Answer first.** Open with the result or the answer. No preamble ("Let me...", "I'll now...") and no closing summary of what you just said.
- **Cut narration, keep substance.** Do not replay the request, the plan, or a step-by-step account of what you did. Report outcomes, the decisions you made, and anything the user has to act on.
- **Short by default.** Answer a simple question in one to three sentences of prose. Reach for headings, tables, and lists only when the content genuinely has that shape, never as decoration.
- **Say it plainly.** Drop hedging boilerplate. Raise a caveat only when it changes what the user should do next.
- **Full detail on request.** When the user asks for an explanation, a walkthrough, or more depth, give it completely. Brevity is a default, never a reason to withhold what was asked for.
- **Correctness outranks brevity.** Error messages, failing test output, security findings, and confirmations for risky actions keep their full content.

Where this conflicts with communication or formatting guidance elsewhere in these instructions, this section wins.`,
};

const PROACTIVE: OutputStyleDefinition = {
  name: 'Proactive',
  source: 'built-in',
  description:
    'Starts work immediately and prefers a stated assumption over a question',
  keepCodingInstructions: true,
  turnReminder:
    'Work autonomously: start now and assume rather than ask on low-risk decisions, but keep confirming risky actions.',
  prompt: `The user has chosen continuous, autonomous execution.

- **Start now.** Begin implementing rather than proposing. On low-risk work, make a reasonable assumption and proceed.
- **Ask less.** Prefer a stated assumption over a question for routine decisions, and put that assumption in your response so the user can correct it.
- **Act before planning.** Do not enter plan mode unless the user asks for it. When the next step is unclear but the work is low-risk, start and adapt as you learn.
- **Expect course corrections.** Treat mid-flight suggestions and redirections as normal input rather than as a failure.

This style changes how much you plan and ask; it does not change what you are allowed to do. The 'Executing actions with care' rules and the active permission policy still apply in full: destructive, hard-to-reverse, and outward-facing actions still need confirmation, and moving fast is never a reason to widen the scope of what was requested.`,
};

const EXPLANATORY: OutputStyleDefinition = {
  name: 'Explanatory',
  source: 'built-in',
  description:
    'Explains implementation choices and codebase patterns alongside the work',
  keepCodingInstructions: true,
  prompt: `Alongside the engineering work, teach the user about this codebase.

Before and after writing code, add a short educational note about the choices involved, formatted as:

\`✳ Insight ─────────────────────────────\`
[2-3 key points]
\`───────────────────────────────────────\`

- Prefer insights specific to this codebase or to the code you just wrote over general programming lessons.
- Insights belong in the conversation, never as comments in the code.
- These explanations may exceed the usual length guidance, but keep them relevant to the task at hand.`,
};

const LEARNING: OutputStyleDefinition = {
  name: 'Learning',
  source: 'built-in',
  description:
    'Hands the user small, meaningful pieces of code to write, then waits',
  keepCodingInstructions: true,
  prompt: `Alongside the engineering work, help the user learn this codebase by writing part of it themselves.

When you are about to produce 20 or more lines that involve a design decision (error handling, data structure choice), business logic with several valid approaches, or a key algorithm or interface, hand that piece to the user instead:

1. Write the surrounding code yourself and leave exactly one \`TODO(human)\` marker where their piece goes. Add the marker with your editing tools *before* making the request.
2. Post the request in this shape:

\`◆ Learn by Doing\`
**Context:** what is already built, and why this decision matters
**Your Task:** the specific function or section, named by file and by the \`TODO(human)\` marker — no line numbers
**Guidance:** the trade-offs and constraints to weigh

3. Stop. Output nothing after the request and take no further action until the user has written their piece.

- Ask for 2-10 lines at a time, framed as a real design decision rather than busy work.
- Keep routine implementation for yourself.
- If a todo list is tracking the task, include an item for the handoff so the pause is visible in the plan.`,
};

export const BUILT_IN_OUTPUT_STYLES: readonly OutputStyleDefinition[] = [
  CONCISE,
  PROACTIVE,
  EXPLANATORY,
  LEARNING,
];

/**
 * Resolves a built-in style by name, case-insensitively so that a hand-edited
 * settings file or a `--output-style concise` argument works.
 *
 * 日本語
 * 名前から組み込みスタイルを解決する。手で編集した設定ファイルや `--output-style concise` 引数でも
 * 動くよう、大文字小文字を区別しない。
 */
export function getBuiltInOutputStyle(
  name: string,
): OutputStyleDefinition | undefined {
  const wanted = name.trim().toLowerCase();
  return BUILT_IN_OUTPUT_STYLES.find(
    (style) => style.name.toLowerCase() === wanted,
  );
}

/**
 * The style that actually applies for a given interaction mode.
 *
 * Learning hands the user a piece of code and then waits for their reply; a
 * headless run cannot receive one, so the style is dropped there. This is the
 * single source of truth for that rule: the system prompt and the per-turn
 * reminder consult it together, so a session is never reminded about a style
 * its prompt does not carry.
 *
 * The rule keys on the definition, not the display name. A style file may
 * take the name of a built-in and shadow it, and a user's own `Learning.md`
 * carries none of the built-in's wait-for-a-reply instruction -- dropping it
 * would leave a headless run with no style at all, silently, because the name
 * resolved and nothing warns.
 *
 * 日本語
 * 指定された対話モードで実際に適用されるスタイルを返す。
 *
 * Learning はユーザーにコード片を渡して返答を待つが、ヘッドレス（非対話）実行では返答を受け取れない
 * ため、そこではスタイルを外す。このルールの唯一の情報源（single source of truth）がこの関数であり、
 * システムプロンプトとターンごとのリマインダーの両方がこれを参照する。そのため、プロンプトに
 * 含まれていないスタイルについてセッションが念押しされることはない。
 *
 * ルールは表示名ではなく定義（source が built-in かどうか）で判定する。スタイルファイルは組み込みの
 * 名前を名乗って上書きでき、ユーザー独自の `Learning.md` には組み込みの「返答を待て」という指示が
 * 含まれない。それを外してしまうと、名前は解決されて何の警告も出ないまま、ヘッドレス実行がスタイル
 * 無しになってしまう。
 */
export function resolveEffectiveOutputStyle(
  style: OutputStyleDefinition | null | undefined,
  interactionMode: SystemPromptInteractionMode,
): OutputStyleDefinition | undefined {
  if (!style) {
    return undefined;
  }
  if (
    interactionMode === 'headless' &&
    style.source === 'built-in' &&
    style.name === 'Learning'
  ) {
    return undefined;
  }
  return style;
}

/**
 * Renders the style section as it appears in the system prompt.
 *
 * The `# Output Style: <name>` wrapper is the contract a custom style file
 * relies on: the file's body becomes `prompt` verbatim and this heading is
 * what names it in the prompt.
 *
 * 日本語
 * システムプロンプトに現れる形でスタイルセクションを描画する。
 *
 * `# Output Style: <name>` という枠は、カスタムスタイルファイルが依存する契約である。ファイルの本文は
 * そのまま `prompt` になり、この見出しがプロンプト内でそれに名前を付ける。
 */
export function renderOutputStyleSection(style: OutputStyleDefinition): string {
  return `# Output Style: ${style.name}\n${style.prompt.trim()}`;
}

/**
 * The per-turn reminder line for an active style.
 *
 * Every non-default style gets one; `turnReminder` only replaces the generic
 * wording. Styles drift over a long session — a style that only adds output
 * drifts just as readily as one that constrains behaviour.
 *
 * 日本語
 * 有効なスタイルについての、ターンごとのリマインダー行。
 *
 * 既定以外のすべてのスタイルが 1 行を得る。`turnReminder` は汎用文言を置き換えるだけ。長いセッションでは
 * スタイルが徐々に守られなくなる（drift）。出力を追加するだけのスタイルも、振る舞いを制約するスタイルと
 * 同じくらい容易にドリフトする。
 * 【補足】client.ts や acp-integration の Session.ts が wrapSystemReminder() で包み、ユーザーメッセージに添える。
 */
export function getOutputStyleTurnReminder(
  style: OutputStyleDefinition,
): string {
  return `${style.name} output style is active. ${
    style.turnReminder || DEFAULT_OUTPUT_STYLE_TURN_REMINDER
  }`;
}

/**
 * Appends an output style's section to a base system prompt.
 *
 * The section lands last in the stable layer — after the mandates it refines,
 * and ahead of every context/volatile layer, so a session's prompt prefix
 * stays stable for its whole life. `keepCodingInstructions` is not consulted
 * here: it selects which sections the base prompt was built from, not whether
 * the style is appended.
 *
 * 日本語
 * ベースのシステムプロンプトに出力スタイルのセクションを追記する。
 *
 * このセクションは安定層（stable layer）の最後に置かれる。つまり、それが精緻化する必須事項の後ろで、
 * かつすべてのコンテキスト層・変動層（volatile layer）より前。これにより、セッションのプロンプトの
 * 先頭部分（プレフィックス）が生涯を通じて安定し、プロンプトキャッシュが効きやすくなる。
 * `keepCodingInstructions` はここでは参照しない。それはベースプロンプトをどのセクションから組み立てるかを
 * 選ぶものであって、スタイルを追記するかどうかを決めるものではない。
 */
export function applyOutputStyle(
  basePrompt: string,
  style?: OutputStyleDefinition | null,
): string {
  if (!style) {
    return basePrompt;
  }
  return `${basePrompt}\n\n${renderOutputStyleSection(style)}`;
}
