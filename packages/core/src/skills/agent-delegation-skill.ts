/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview How the model reaches the bundled `agent-delegation` reference.
 *
 * Prompt-writing craft is the part of the Agent tool's guidance that only the
 * turn actually briefing an agent needs, while the tool's description is paid
 * for on every turn of every session (#12054). It therefore lives in a bundled
 * skill, and the description carries a pointer — or, where no skill can be
 * loaded, the reference itself. The four-way decision is shared with the
 * `workflow-authoring` reference; see `bundled-reference.ts`.
 *
 * What stays in the description on purpose: when to delegate at all, how a
 * background agent reports back, the rules against peeking, racing and
 * relaunching, disjoint write scopes for concurrent agents, and the fork facts
 * that shape the call (`fork_turns`, no `model` on a fork, pass a `name`). A
 * model that never loads this skill still makes correct, safe calls; it just
 * writes a less well-briefed prompt.
 *
 * 日本語
 * モデルが同梱（bundled）リファレンス `agent-delegation` にどうやって到達するかを決める。
 *
 * プロンプトの書き方のノウハウは、Agent ツールのガイダンスのうち「実際にエージェントへ
 * 指示を出すターン」だけが必要とする部分である。一方、ツールの説明文（description）は
 * すべてのセッションのすべてのターンでトークンコストがかかる（#12054）。そのため
 * ノウハウは同梱スキルに置き、説明文にはそのスキルへのポインター（案内文）を載せる。
 * スキルをロードできない環境では、リファレンス本体そのものを説明文に載せる。
 * この 4 通りの判定は `workflow-authoring` リファレンスと共通で、`bundled-reference.ts` を参照。
 *
 * 意図的に説明文側に残している内容: そもそも委任すべきかどうか、バックグラウンド
 * エージェントがどう結果を報告するか、覗き見・競合・再起動を禁じるルール、並行エージェント
 * 間で書き込み範囲を重ならないようにすること、そして呼び出し方に影響するフォーク（fork）
 * の事実（`fork_turns`、フォークには `model` を指定しない、`name` を渡す）。
 * このスキルを一度もロードしないモデルでも正しく安全な呼び出しはできる。
 * ただ、指示プロンプトの質が少し下がるだけである。
 */

// 【補足】このファイルの役割: Agent ツール（packages/core/src/tools/agent/agent.ts）の
// 説明文に入れる「## Writing the prompt」節を組み立てる。
// 1. resolveAgentDelegationSurface() で、このセッションでのリファレンスの見せ方
//    （pointer / pointer-via-tool-search / inline / withheld）を決める。
// 2. buildAgentDelegationSection() で、その見せ方に応じた文字列を返す。
// 判定ロジック本体は bundled-reference.ts にあり、workflow-authoring-skill.ts と共有している。
// agent.ts の AgentTool コンストラクタで resolveAgentDelegationSurface() が一度だけ呼ばれて結果が保持され、
// 説明文を組み立て直す updateDescriptionAndSchema() のたびに buildAgentDelegationSection() で節が生成される。

import type { Config } from '../config/config.js';
import { ToolDisplayNames } from '../tools/tool-names.js';
import {
  readBundledReference,
  resolveBundledReferenceSurface,
  toolSearchBridgeSentence,
  type BundledReferenceSurface,
} from './bundled-reference.js';

/** Name of the bundled reference, as the model would invoke it. （モデルが Skill ツールで呼び出すときの同梱リファレンス名） */
export const AGENT_DELEGATION_SKILL_NAME = 'agent-delegation';

// 【補足】このセッションで agent-delegation リファレンスをどう見せるかを返す薄いラッパー。
// 実際の判定は bundled-reference.ts の resolveBundledReferenceSurface() に委ねる。
export function resolveAgentDelegationSurface(
  config: Config,
): BundledReferenceSurface {
  return resolveBundledReferenceSurface(config, AGENT_DELEGATION_SKILL_NAME);
}

// 【補足】スキルをロードできる場合に説明文へ入れる案内文（ポインター）。
// 本体は数行だけで、詳細はスキルをロードしたときに初めてコンテキストへ入る。
const POINTER = `## Writing the prompt

Before writing a delegation prompt, load the \`${AGENT_DELEGATION_SKILL_NAME}\` skill — what to put in the prompt, what not to delegate, how a fork prompt differs, and a worked example.`;

/**
 * Leads the inlined reference, mirroring the workflow reference's note: the
 * body is written for sessions that can load skills, so say up front that the
 * pointers inside it do not apply here. The "even one named in a skill
 * listing" clause is load-bearing, not courtesy: a session whose
 * `tools.eager` allowlist withholds the Skill tool still gets an
 * `<available_skills>` prelude naming this skill in the same request, and
 * without the clause the description contradicts the listing. The workflow
 * note's second clause ("Where it points at another skill…") is dropped on
 * purpose: this reference names no other skill. A rule separator follows,
 * because the body opens with its own title and would otherwise read as a
 * continuation of the fork section above it.
 *
 * 日本語
 * 本体をインライン展開するときの冒頭に置く注記。workflow リファレンスの注記にならっている。
 * 本文はスキルをロードできるセッション向けに書かれているので、本文中の案内（ポインター）は
 * ここでは当てはまらないと最初に断っておく。「スキル一覧に名前が出ていても」という一節は
 * 単なる丁寧さではなく必須である: `tools.eager` 許可リストで Skill ツールが隠された
 * セッションでも、同じリクエスト内の `<available_skills>` 前置きにはこのスキル名が載るため、
 * この一節がないと説明文とスキル一覧が矛盾してしまう。workflow 側の注記にある 2 つ目の節
 * （「別のスキルを指している箇所は…」）は意図的に省いている。このリファレンスは他のスキルを
 * 参照しないからである。本文は独自のタイトルで始まり、そのままだと上のフォーク節の続きに
 * 見えてしまうため、区切り線（---）を後ろに置く。
 */
const INLINE_NOTE =
  'Skills cannot be loaded in this session, even one named in a skill listing, so the delegation reference follows in full.';

/**
 * The Agent tool's prompt-writing section for this session.
 *
 * Empty when the user turned the reference off — inlining would put back, at
 * the per-turn price, exactly the text they asked to remove.
 *
 * 日本語
 * このセッション用の、Agent ツールの「プロンプトの書き方」節を返す。
 *
 * ユーザーがこのリファレンスを無効化した場合は空文字列を返す。インライン展開すると、
 * ユーザーが削除を求めたテキストそのものを、毎ターン課金される形で戻してしまうためである。
 *
 * 【補足】switch の各 case:
 * - 'pointer': スキル名を案内するだけ。
 * - 'pointer-via-tool-search': 案内に加え、tool_search + tool_call 経由で Skill ツールに届く旨を付ける。
 * - 'inline': 注記 + 区切り線 + SKILL.md 本文を丸ごと載せる。
 * - 'withheld': 何も載せない。
 */
export function buildAgentDelegationSection(
  surface: BundledReferenceSurface,
): string {
  switch (surface) {
    case 'pointer':
      return POINTER;
    case 'pointer-via-tool-search':
      return `${POINTER} ${toolSearchBridgeSentence(ToolDisplayNames.SKILL)}`;
    case 'inline': {
      // resolveBundledReferenceSurface returns 'inline' only when this same
      // read was truthy, and the read is memoized for the process — but that
      // coupling is another module's promise, so fall back to the pointer
      // rather than emit the note over no body.
      //
      // 日本語
      // resolveBundledReferenceSurface が 'inline' を返すのは、これと同じ読み込みが
      // 成功（truthy）したときだけで、その読み込みはプロセス内でメモ化されている。
      // とはいえ、その結びつきは別モジュールの約束にすぎないので、本文がない状態で
      // 注記だけを出すのではなく、ポインターにフォールバックする。
      const reference = readBundledReference(AGENT_DELEGATION_SKILL_NAME);
      return reference
        ? `${INLINE_NOTE}\n\n---\n\n${reference.body.trim()}`
        : POINTER;
    }
    case 'withheld':
      return '';
    default: {
      // Typed `never` so a new surface is a compile error rather than a
      // silently empty section.
      // 日本語
      // `never` 型にしておくことで、surface の種類が増えたときに黙って空の節になるのではなく
      // コンパイルエラーになる（網羅性チェック。Java の sealed + switch パターンに近い）。
      const unhandled: never = surface;
      return unhandled;
    }
  }
}
