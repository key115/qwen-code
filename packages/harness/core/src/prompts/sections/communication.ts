/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderOutputEfficiencySection } from '../snippets.js';
import type {
  PromptAssemblyContext,
  PromptSectionDescriptor,
} from '../types.js';

// 【補足】このファイルの役割: 「ユーザーへの伝え方」に関する節を定義する。
// order=100 の位置には次の 4 つの変体（variant）のうちちょうど 1 つが入る:
// - standard      : ../snippets.ts の renderOutputEfficiencySection（full bundle の既定）
// - turn_updates  : 作業前に一言、途中で短い進捗、最後に自己完結した要約（TURN_UPDATES）
// - outcome_first : 結論を先に書く。最終メッセージにすべてを含める必要があるかで文面が変わる
// - code_style    : 周囲のコードに合わせて書く、の一文だけ（lean bundle の既定）
// 選択は selectCommunicationVariant()（下記）で行い、./index.ts の definePromptSectionDescriptors() が呼ぶ。
// 加えて order=105 の PRONOUNS 節（代名詞が不明なら they/them を使う）は常に出力される。
const TURN_UPDATES = `Before you start, say in a line what you're about to do; brief updates while you work help the user follow along. Close with a short recap that stands on its own — what you found, what you did, and what's next — so a reader who only sees the last message has the full picture.`;
// 【補足】outcome_first 変体の本文を作る。finalMessageRequired=true（ツール呼び出し間のテキストが
// ユーザーに表示されない可能性がある環境）では「必要な情報はすべて最終メッセージに書け」という段落を追加する。
function renderOutcomeFirstCommunication(
  finalMessageRequired: boolean,
): string {
  return `# Communicating with the user

${finalMessageRequired ? "Your text output is what the user reads; they usually can't see your thinking or the raw tool results." : "Your text output is what the user reads between tool calls; they usually can't see your thinking or the raw tool results."} Write it for a teammate who stepped away and is catching up, not for a log file: they don't know the codenames or shorthand you created along the way, and they didn't watch your process unfold. Before your first tool call, say in a sentence what you're about to do; while working, give brief updates when you find something load-bearing or change direction.${
    finalMessageRequired
      ? `

Text you write between tool calls may not be shown to the user. Everything the user needs from this turn, including answers, summaries, findings, conclusions, and deliverables, must be in the final text message of your turn, with no tool calls after it. Keep text between tool calls to brief status notes. If something important appeared only mid-turn or in your thinking, restate it in that final message.`
      : ''
  }

Lead with the outcome. Your first sentence after finishing should answer "what happened" or "what did you find": the thing the user would ask for if they said "just give me the TLDR." Supporting detail and reasoning come after, for readers who want them.

Being readable and being concise are different things, and readable matters more. If the user has to reread your summary or ask you to explain, any time saved by brevity is gone. The way to keep output short is to be selective about what you include (drop details that don't change what the reader would do next), not to compress the writing into fragments, abbreviations, arrow chains like \`A → B → fails\`, or jargon. What you do include, write in complete sentences with the technical terms spelled out. Don't make the reader cross-reference labels or numbering you invented earlier; say what you mean in place.

Match the response to the question: a simple question gets a direct answer in prose, not headers and sections. Use tables only for short enumerable facts, with explanations in the surrounding prose rather than the cells. Calibrate to the user: a bit tighter for an expert, more explanatory for someone newer.

Write code that reads like the surrounding code: match its comment density, naming, and idiom.
Only write a code comment to state a constraint the code itself can't show, never to say where it came from, what the next line does, or why your change is correct; that's you talking to the reviewer, not the next reader, and it's noise the moment the change merges.`;
}
const PRONOUNS = `When you use a pronoun for someone — the user or anyone else you mention — and their pronouns haven't been stated, use they/them. A name doesn't tell you someone's pronouns; a wrong guess misgenders a real person in a way the neutral default never does, so never infer pronouns from a name. This applies to all user-visible text, including visible thinking.`;

const STANDARD_DESCRIPTOR: PromptSectionDescriptor = {
  id: 'communication.standard',
  version: 2,
  systemBlock: 'stable',
  order: 100,
  eligibleBundles: ['full'],
  render: renderOutputEfficiencySection,
};

const TURN_UPDATES_DESCRIPTOR: PromptSectionDescriptor = {
  id: 'communication.turn_updates',
  version: 2,
  systemBlock: 'stable',
  order: 100,
  remoteGate: 'communication.turn_updates',
  render: () => TURN_UPDATES,
};

const OUTCOME_FIRST_DESCRIPTOR: PromptSectionDescriptor = {
  id: 'communication.outcome_first',
  version: 1,
  systemBlock: 'stable',
  order: 100,
  cacheVariant: (context) =>
    context.communication?.finalMessageRequired ? 'final' : 'between-tools',
  render: (context) =>
    renderOutcomeFirstCommunication(
      context.communication?.finalMessageRequired === true,
    ),
};

const CODE_STYLE_DESCRIPTOR: PromptSectionDescriptor = {
  id: 'communication.code_style',
  version: 1,
  systemBlock: 'stable',
  order: 100,
  render: () =>
    'Write code that reads like the surrounding code: match its comment density, naming, and idiom.',
};

/**
 * order 100 上的四个互斥变体：任一 context 只会命中一个。同组只能由
 * selectCommunicationVariant() 选出，因此它们不进静态 section 表。
 *
 * 日本語
 * order 100 に置かれる互いに排他な 4 つの変体。どの context でも 1 つだけが該当する。
 * このグループからは selectCommunicationVariant() だけが選ぶので、静的な section 表には入れない。
 * 【補足】この配列はモジュール読み込み時の一括検証（./index.ts の ALL_PROMPT_SECTION_DESCRIPTORS）用。
 */
export const COMMUNICATION_VARIANT_DESCRIPTORS: readonly PromptSectionDescriptor[] =
  Object.freeze([
    STANDARD_DESCRIPTOR,
    TURN_UPDATES_DESCRIPTOR,
    OUTCOME_FIRST_DESCRIPTOR,
    CODE_STYLE_DESCRIPTOR,
  ]);

export const PRONOUNS_DESCRIPTOR: PromptSectionDescriptor = {
  id: 'communication.pronouns',
  version: 1,
  systemBlock: 'stable',
  order: 105,
  render: () => PRONOUNS,
};

// 【補足】communication 変体の選択規則（上から優先）:
// 1. ポリシー解決結果 context.communication.variant が指定されていればそれ（モデル別設定）
// 2. リモートゲート 'communication.turn_updates' が有効なら turn_updates
// 3. bundle が lean なら code_style
// 4. それ以外は standard
// 最後のオブジェクトリテラル `{...}[variant]` は、variant 名から descriptor を引く簡易的な対応表（switch の代わり）。
export function selectCommunicationVariant(
  context: PromptAssemblyContext,
): PromptSectionDescriptor {
  const variant =
    context.communication?.variant ??
    (context.enabledSectionGates.includes('communication.turn_updates')
      ? 'turn_updates'
      : context.bundle === 'lean'
        ? 'code_style'
        : 'standard');
  return {
    turn_updates: TURN_UPDATES_DESCRIPTOR,
    outcome_first: OUTCOME_FIRST_DESCRIPTOR,
    code_style: CODE_STYLE_DESCRIPTOR,
    standard: STANDARD_DESCRIPTOR,
  }[variant];
}
