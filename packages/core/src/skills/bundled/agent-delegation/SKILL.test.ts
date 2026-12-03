/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同梱スキル agent-delegation（サブエージェントへの委任プロンプトの
// 書き方リファレンス）の SKILL.md と、AgentTool（packages/core/src/tools/agent/agent.ts）の
// ツール説明文（description）との「分担」を検証するテスト。
// ガイダンスの一部はトークン節約のため、毎リクエスト送られるツール説明文から、必要なときだけ
// 読み込まれるスキル本文へ移された。このテストは次を保証する:
// 1. 移した文言はスキル側にあり、ツール説明文とフロントマターには無い（二重課金・消失の防止）
// 2. 残した文言はツール説明文にあり、スキル側には無い
// 3. スキルを読み込めるかどうか・ユーザーが無効化したかどうか（route）に応じて、説明文が
//    「スキルへの案内（pointer）」「全文埋め込み（inline）」「何も載せない（withheld）」に切り替わる
// ルーティングの実体は packages/core/src/skills/bundled-reference.ts の resolveBundledReferenceRoute()。
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../../config/config.js';
import type { SubagentManager } from '../../../subagents/subagent-manager.js';
import { ToolDisplayNames, ToolNames } from '../../../tools/tool-names.js';
import { ToolMode } from '../../../tools/code-mode.js';
import { AgentTool } from '../../../tools/agent/agent.js';
import { parseSkillContent } from '../../skill-load.js';
import { AGENT_DELEGATION_SKILL_NAME } from '../../agent-delegation-skill.js';
import { toolSearchBridgeSentence } from '../../bundled-reference.js';

// 【補足】このテストファイルと同じディレクトリの SKILL.md を読み、フロントマターと本文にパースする。
function loadSkill() {
  const skillPath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'SKILL.md',
  );
  return parseSkillContent(fs.readFileSync(skillPath, 'utf8'), skillPath);
}

/** Collapse runs of whitespace so a re-flowed paragraph does not break an anchor. （連続する空白を 1 つにまとめ、段落の折り返し位置が変わっても検索用の文言（anchor）が一致するようにする） */
function collapse(text: string): string {
  return text.replace(/\s+/g, ' ');
}

function skillProse(): string {
  return collapse(loadSkill().body);
}

/**
 * The frontmatter `description` and `when_to_use` are per-request surfaces
 * as well, and separate ones from the body: the session-start prelude renders
 * bundled entries verbatim into the `<available_skills>` block
 * (`environmentContext.ts` keeps them whole while trimming towards
 * `MAX_SKILL_LISTING_CHARS`), and `renderAvailableSkillsBlock` appends
 * `when_to_use` inside `<description>`. So a kept rule widened into either
 * field — the natural lever, since it is what lets the model recall the
 * skill — would be charged on every request, and the body-only negative half
 * below would never see it.
 *
 * 日本語
 * フロントマターの `description` と `when_to_use` も、本文とは別の「毎リクエスト送られる場所」である。
 * セッション開始時の前置き（prelude）は同梱エントリを `<available_skills>` ブロックにそのまま描画し
 * （`environmentContext.ts` は `MAX_SKILL_LISTING_CHARS` に向けて削る際も同梱分は丸ごと残す）、
 * `renderAvailableSkillsBlock` は `when_to_use` を `<description>` の中に追記する。したがって、
 * 残すべきルールをどちらかのフィールドに書き広げると — モデルにスキルを思い出させる自然な手段なので
 * やりがち — 毎リクエスト課金されることになり、しかも下の「本文だけを見る」否定側の検証では検出できない。
 */
function skillFrontmatter(): string {
  const skill = loadSkill();
  // Optional, because the render's gate is truthiness rather than presence.
  // whenToUse は省略可能。描画側の判定が「存在するか」ではなく「truthy か」なので `?? ''` で空にする。
  return collapse(`${skill.description} ${skill.whenToUse ?? ''}`);
}

/**
 * The Agent tool's description in a session that can load skills — the shape
 * almost every session sends, and the one the moved guidance must be gone
 * from. `skills: false` models a session with no route to any skill, where the
 * reference travels inside the description instead. `skillDeferred: true`
 * models a `tools.eager` allowlist withholding the Skill tool, reachable only
 * through the tool_search + tool_call bridge. `bundledDisabled: true`
 * models a user who turned off the whole bundled level, and
 * `skillDisabledByName: true` one who named this reference in
 * `skills.disabled`; in either the description carries neither.
 * `toolMode: ToolMode.CodeModeOnly` models a session where `tool_call` is
 * hidden, so a deferred Skill tool is reached through the `exec` binding
 * instead.
 *
 * 日本語
 * スキルを読み込めるセッションでの Agent ツールの説明文 — ほぼすべてのセッションが送る形であり、
 * 移動したガイダンスが消えていなければならない形。`skills: false` はどのスキルにも到達できない
 * セッションを表し、その場合リファレンスは説明文の中に埋め込まれる。`skillDeferred: true` は
 * `tools.eager` 許可リストが Skill ツールを差し控え、tool_search + tool_call の橋渡し（bridge）経由でしか
 * 届かない状態を表す。`bundledDisabled: true` は bundled レベル全体をオフにしたユーザー、
 * `skillDisabledByName: true` は `skills.disabled` でこのリファレンスを名指ししたユーザーを表し、
 * どちらでも説明文には何も載らない。`toolMode: ToolMode.CodeModeOnly` は `tool_call` が隠され、
 * 差し控えられた Skill ツールに `exec` バインディング経由で到達するセッションを表す。
 * 【補足】Config を本物で作ると依存が多すぎるため、AgentTool が参照するメソッドだけを持つ
 * スタブオブジェクトを `as unknown as Config` で型を偽って渡している（Java のモックと違い、
 * TypeScript は構造的型付けなので必要なメソッドだけあれば実行時は動く）。オプションの各フラグは
 * スプレッド構文 `...(cond ? {...} : {})` でメソッドの有無そのものを切り替えている。
 */
async function agentDescription({
  skills = true,
  bundledDisabled = false,
  skillDisabledByName = false,
  skillDeferred = false,
  toolMode = ToolMode.Direct,
}: {
  skills?: boolean;
  bundledDisabled?: boolean;
  skillDisabledByName?: boolean;
  skillDeferred?: boolean;
  /**
   * Always declared on the stub rather than left absent: an omitted
   * `getToolMode` yields `undefined`, which the route resolver treats exactly
   * like `Direct`, so a stub without the method cannot tell the two apart and
   * the CodeModeOnly guard would be untested on this path.
   *
   * 日本語
   * スタブ上では常にこのメソッドを宣言し、省略しない: `getToolMode` を省くと `undefined` になり、
   * ルート解決側はそれを `Direct` とまったく同じに扱うため、メソッドの無いスタブでは両者を区別できず、
   * この経路で CodeModeOnly 用のガードが未テストになってしまう。
   */
  toolMode?: ToolMode;
} = {}): Promise<string> {
  const subagentManager = {
    listSubagents: vi.fn().mockResolvedValue([]),
    addChangeListener: vi.fn().mockReturnValue(() => {}),
    getAvailableModelGrades: vi.fn().mockReturnValue(new Map()),
  } as unknown as SubagentManager;
  const config = {
    getSubagentManager: () => subagentManager,
    getLlmClient: () => undefined,
    isAgentTeamEnabled: () => false,
    isTodoWriteEnabled: () => true,
    getToolMode: () => toolMode,
    // Read before the Skill tool is asked about: a user opt-out wins over the
    // lack of a route, which is the ordering the withheld test below pins.
    // Skill ツールについて問い合わせるより先に読まれる: ユーザーのオプトアウト（無効化）は
    // 「到達経路が無い」ことより優先される。下の withheld テストが固定しているのはこの順序。
    ...(bundledDisabled
      ? { getDisabledSkillLevels: () => new Set(['bundled']) }
      : {}),
    // The other opt-out lever, `skills.disabled` naming this reference. It
    // decides on the name it is handed, as the real `Config.isSkillEnabled`
    // does, and the disabled name is spelled out as the literal a user writes
    // in `settings.json` rather than read from the exported constant — so a
    // drift in the name the production code probes turns the by-name case red
    // instead of quietly leaving the reference in every request.
    // もう一つのオプトアウト手段、`skills.disabled` でこのリファレンスを名指しするケース。本物の
    // `Config.isSkillEnabled` と同様に渡された名前で判定し、無効化する名前は export された定数から読まず、
    // ユーザーが `settings.json` に書くリテラル文字列で直書きしている — こうすることで、本番コードが
    // 問い合わせる名前がずれた場合に「名前指定」ケースが赤になり、リファレンスが黙って毎リクエストに
    // 残り続ける事態を防ぐ。
    ...(skillDisabledByName
      ? {
          isSkillEnabled: (skill: { name: string; level?: string }) =>
            skill.level === 'bundled' && skill.name !== 'agent-delegation',
        }
      : {}),
    // 【補足】skills=true のときだけ SkillManager と ToolRegistry を生やす。skillDeferred なら
    // Skill ツールが「許可保留（permission deferred）」扱いになり、tool_search / tool_call 経由でのみ届く。
    ...(skills
      ? {
          getSkillManager: () => ({}),
          getToolRegistry: () => ({
            getAllToolNames: () =>
              skillDeferred
                ? [
                    ToolNames.AGENT,
                    ToolNames.SKILL,
                    ToolNames.TOOL_SEARCH,
                    ToolNames.TOOL_CALL,
                  ]
                : [ToolNames.AGENT, ToolNames.SKILL],
            isPermissionDeferred: (name: string) =>
              skillDeferred && name === ToolNames.SKILL,
          }),
        }
      : {}),
  } as unknown as Config;
  // 【補足】AgentTool はコンストラクタと refreshSubagents() で説明文を組み立てる。その結果を空白正規化して返す。
  const tool = new AgentTool(config);
  await tool.refreshSubagents();
  return collapse(tool.description);
}

describe('bundled agent-delegation skill', () => {
  it('is the delegation-prompt reference, and says what it does not carry', () => {
    const skill = loadSkill();

    expect(skill.name).toBe(AGENT_DELEGATION_SKILL_NAME);
    expect(skill.description).toContain('Load before writing a delegation');
    // The reference is loadable on the model's own initiative, so it has to
    // say where the rules it does not repeat live. A model that read only
    // this must not conclude it has the whole contract.
    // このリファレンスはモデル自身の判断で読み込めるので、ここで繰り返していないルールがどこにあるかを
    // 明記しなければならない。これだけを読んだモデルが「契約の全体を把握した」と誤解してはいけない。
    expect(skill.description).toContain("the Agent tool's own description");
    expect(skillProse()).toContain(
      "stay in the Agent tool's description — this reference does not repeat them",
    );
  });

  // Guidance that left the tool description for this skill. Each anchor is
  // asserted in BOTH directions, in one table: present in the skill, and
  // absent from the description a session that can load skills sends. Either
  // half alone would let the guidance vanish, or be pasted back, with every
  // test green.
  // ツール説明文からこのスキルへ移したガイダンス。各 anchor（検索用の文言）を 1 つの表で双方向に
  // 検証する: スキルには存在し、スキルを読み込めるセッションが送る説明文には存在しない。片方だけでは、
  // ガイダンスが消えたり説明文に貼り戻されたりしても、テストがすべて緑のままになってしまう。
  describe.each([
    ['Brief the agent like a smart colleague'],
    ["Explain what you're trying to accomplish and why"],
    ["Describe what you've already learned or ruled out"],
    // Relocated verbatim from the description's bullet list; pinned here
    // because nothing else in the repo asserts this sentence.
    // 説明文の箇条書きからそのまま移したもの。リポジトリ内でこの文を検証している箇所が他に無いのでここで固定する。
    ['Give enough context about the surrounding problem'],
    ['If you need a short response, say so explicitly'],
    ['For lookups, provide the exact target'],
    ['Provide clear, detailed prompts so the agent can work autonomously'],
    ['Clearly tell the agent whether you expect it to write code'],
    ['Terse command-style prompts produce shallow, generic work'],
    ['Never delegate understanding'],
    ['based on your findings, fix the bug'],
    // Prettier normalizes markdown emphasis to `_`, so this sentence reads
    // `_directive_` here where the tool description spelled it `*directive*`.
    // Prettier が Markdown の強調記法を `_` に正規化するため、ツール説明文で `*directive*` だった箇所はここでは `_directive_` になる。
    ['With the default full history, the prompt is a _directive_'],
    ['what another agent is handling'],
    ['test-runner'],
    ['function isPrime(n)'],
  ])('moved out of the tool description: %s', (anchor) => {
    it('is in the skill', () => {
      expect(skillProse()).toContain(anchor);
    });
    it('is not in the description', async () => {
      expect(await agentDescription()).not.toContain(anchor);
    });
    // The move only saves what the listing does not charge again: a bundled
    // entry is kept whole by `trimSkillEntriesTowardsBudget`, so a moved rule
    // widened into the frontmatter would be paid for on every request with
    // the skill never loaded, and `skillProse()` above — body-only — would
    // not see it.
    // 移動による節約は、一覧（listing）が改めて課金しない分だけ。同梱エントリは
    // `trimSkillEntriesTowardsBudget` で丸ごと残されるため、移したルールをフロントマターに書き広げると
    // スキルが一度も読み込まれなくても毎リクエスト課金され、しかも上の本文専用の `skillProse()` では検出できない。
    it('is not in the skill frontmatter either', () => {
      expect(skillFrontmatter()).not.toContain(anchor);
    });
  });

  /**
   * The other half of the split, asserted the same way round: what a model
   * must have without loading anything. These decide whether to delegate at
   * all, shape the call itself, or keep a background agent safe — a session
   * that never loads the skill still has to get them right, so they stay in
   * the description and stay out of the reference, in its body and in the
   * frontmatter that the session-start listing charges for on every request.
   *
   * 日本語
   * 分割のもう半分を同じ向きで検証する: モデルが何も読み込まずに知っていなければならない内容。
   * これらは「そもそも委任するか」「呼び出しそのものの形」「バックグラウンドエージェントの安全」を
   * 左右するので、スキルを一度も読み込まないセッションでも正しく扱える必要がある。だから説明文に残し、
   * リファレンス側（本文にも、セッション開始時の一覧が毎リクエスト課金するフロントマターにも）には置かない。
   */
  describe.each([
    // The block that decides against delegating, and the first item §2 of the
    // design doc lists as deliberately kept. A general compression pass is the
    // live pressure — one was reverted under review in #12142 — and nothing
    // else in the repo asserts this text.
    // 委任しない判断をするブロックであり、設計ドキュメント §2 が「意図的に残す」と最初に挙げている項目。
    // 一般的な圧縮作業が現実の圧力になっており — #12142 のレビューで一度差し戻された — リポジトリ内で
    // この文言を検証している箇所は他に無い。
    ['When NOT to use the Agent tool'],
    ["Don't peek"],
    ["Don't race"],
    ["Don't relaunch"],
    ['## When to fork'],
    ["Don't set `model` on a fork"],
    ['Pass a short `name`'],
    ['Omitting `subagent_type` does NOT fork'],
    ['give concurrent agents disjoint write scopes'],
    ["Treat the agent's output as evidence"],
  ])('kept in the tool description: %s', (anchor) => {
    it('is in the description', async () => {
      expect(await agentDescription()).toContain(anchor);
    });
    it('is not in the skill', () => {
      expect(skillProse()).not.toContain(anchor);
    });
    // Not folded into `skillProse()` above: widening that helper would let the
    // moved-out table's positive half match frontmatter text too, and a rule
    // duplicated into the listing is charged every turn whether or not the
    // skill is ever loaded.
    // 上の `skillProse()` に統合しない理由: あのヘルパーを広げると、「移した」表の肯定側までフロントマター
    // の文言に一致してしまう。また一覧に重複したルールは、スキルが読み込まれるかどうかに関係なく毎ターン課金される。
    it('is not in the skill frontmatter either', () => {
      expect(skillFrontmatter()).not.toContain(anchor);
    });
  });

  it('is named by the description that replaced it', async () => {
    const description = await agentDescription();

    expect(description).toContain(
      `load the \`${AGENT_DELEGATION_SKILL_NAME}\` skill`,
    );
    // The pointer has to say what is in there, or the model cannot tell
    // whether this turn needs it.
    // 案内（pointer）は中身が何かを書かなければならない。さもないとモデルはこのターンで必要かを判断できない。
    expect(description).toContain('what to put in the prompt');
    // The heading the moved section used to own. `agent.test.ts` asserted it
    // before the split and no other test carries it, so without this assertion
    // the pointer could lose the heading that separates it from the fork
    // guidance above it and every test would stay green.
    // 移動したセクションが元々持っていた見出し。分割前は `agent.test.ts` が検証していて他のテストには無いので、
    // この検証が無いと案内文が上の fork ガイダンスとの区切りとなる見出しを失っても、すべてのテストが緑のままになる。
    expect(description).toContain('## Writing the prompt');
  });

  /**
   * A `tools.eager` allowlist that withholds the Skill tool leaves it
   * registered behind the tool_search + tool_call bridge, and the pointer has
   * to say so — otherwise the model tries the Skill tool by name and gets
   * EXECUTION_DENIED. The Workflow side pins the same sentence in
   * workflow-description.test.ts. Mutation check: returning POINTER for the
   * 'pointer-via-tool-search' surface, or passing the bare tool name instead
   * of ToolDisplayNames.SKILL, turns this red.
   *
   * 日本語
   * `tools.eager` 許可リストが Skill ツールを差し控えると、Skill ツールは tool_search + tool_call の
   * 橋渡しの裏に登録されたままになる。案内文はそのことを書かなければならない — さもないとモデルは
   * Skill ツールを名前で直接呼び、EXECUTION_DENIED を受け取る。Workflow 側は同じ文を
   * workflow-description.test.ts で固定している。ミューテーション確認: 'pointer-via-tool-search' に対して
   * POINTER を返す、あるいは ToolDisplayNames.SKILL の代わりに素のツール名を渡すと、このテストは赤になる。
   */
  it('names the tool_search + tool_call bridge when the Skill tool is deferred', async () => {
    const description = await agentDescription({ skillDeferred: true });

    expect(description).toContain(
      `load the \`${AGENT_DELEGATION_SKILL_NAME}\` skill`,
    );
    expect(description).toContain(
      toolSearchBridgeSentence(ToolDisplayNames.SKILL),
    );
  });

  /**
   * The same deferral under `ToolMode.CodeModeOnly`, where `tool_call` is
   * hidden (`code-mode.ts` `HIDDEN_TOOLS`) and the deferred Skill tool is
   * reached through the `exec` binding. The guard that keeps the bridge
   * sentence out of the route exists for this tool above all: `AgentTool`
   * freezes its surface in the constructor, so a dead instruction here is
   * wrong for every remaining turn of the session, while the Workflow
   * description re-asks per turn. `workflow-authoring-skill.test.ts` pins the
   * guard on the Workflow route; this pins it on the Agent route.
   * Mutation check: dropping
   * `config.getToolMode?.() !== ToolMode.CodeModeOnly &&` from
   * `resolveBundledReferenceRoute` turns this red, exactly as it turns the
   * Workflow row red.
   *
   * 日本語
   * 同じ差し控え（deferral）を `ToolMode.CodeModeOnly` で行う場合。このモードでは `tool_call` が隠され
   * （`code-mode.ts` の `HIDDEN_TOOLS`）、差し控えられた Skill ツールには `exec` バインディング経由で届く。
   * 橋渡しの文をルートから外すガードは、何よりこのツールのために存在する: `AgentTool` は説明文を
   * コンストラクタで固定するので、ここに無効な指示が入るとセッションの残り全ターンで誤りになる
   * （Workflow の説明文はターンごとに問い直す）。`workflow-authoring-skill.test.ts` は Workflow 側の
   * ガードを、このテストは Agent 側のガードを固定する。ミューテーション確認:
   * `resolveBundledReferenceRoute` から `config.getToolMode?.() !== ToolMode.CodeModeOnly &&` を削ると、
   * Workflow 側の行と同様にこのテストも赤になる。
   */
  it('points straight at the skill when CodeModeOnly hides the bridge', async () => {
    const description = await agentDescription({
      skillDeferred: true,
      toolMode: ToolMode.CodeModeOnly,
    });

    expect(description).toContain(
      `load the \`${AGENT_DELEGATION_SKILL_NAME}\` skill`,
    );
    expect(description).not.toContain(
      toolSearchBridgeSentence(ToolDisplayNames.SKILL),
    );
  });

  /**
   * A dispatch must not try to override the subagent it names. #12142's review
   * threads carry a real one that asked a read-only, single-file subagent to
   * search the whole repository. The rule sits in this reference rather than in
   * the description because it is prompt-writing craft: a session that never
   * loads it still cannot widen a subagent's tools, it only wastes the call.
   *
   * 日本語
   * 委任時に、名指ししたサブエージェントの定義を上書きしようとしてはいけない。#12142 のレビュースレッドには、
   * 読み取り専用・単一ファイル用のサブエージェントにリポジトリ全体の検索を頼んだ実例がある。このルールを
   * 説明文ではなくこのリファレンスに置くのは、プロンプトを書く技術の話だから: これを読まないセッションでも
   * サブエージェントのツールを広げることはできず、呼び出しが無駄になるだけで済む。
   */
  it("says a custom subagent's definition outranks the prompt", async () => {
    const anchor = "custom subagent's own definition outranks";

    expect(skillProse()).toContain(anchor);
    expect(await agentDescription()).not.toContain(anchor);
  });

  /**
   * A session with no route to any skill gets the reference itself: a pointer
   * there would send the model at something it cannot load. The body is
   * asserted through one moved anchor, so this fails if the inline shape ever
   * silently drops to a pointer.
   *
   * 日本語
   * どのスキルにも到達できないセッションにはリファレンス本体が渡る: そこで案内（pointer）を出すと、
   * モデルを読み込めないものへ向かわせてしまう。本文は移した anchor の 1 つで検証しているので、
   * inline の形が黙って pointer に落ちたらこのテストは失敗する。
   */
  it('travels in the description when no skill can be loaded', async () => {
    const description = await agentDescription({ skills: false });

    expect(description).toContain('Skills cannot be loaded in this session');
    // The clause that reconciles this preamble with the same request's
    // <available_skills> prelude, which lists this skill by name: without it
    // the description denies a skill the listing just offered, and the model
    // spends a call finding out. Dropping it from INLINE_NOTE turns this red.
    // この前置きと、同じリクエストの <available_skills> 前置き（このスキルを名前で列挙している）とを
    // 整合させる一節。これが無いと、一覧が今提示したスキルを説明文が否定することになり、モデルはそれを
    // 確かめるために呼び出しを 1 回浪費する。INLINE_NOTE からこれを消すとこのテストは赤になる。
    expect(description).toContain('even one named in a skill listing');
    expect(description).toContain('Never delegate understanding');
    expect(description).not.toContain(
      `load the \`${AGENT_DELEGATION_SKILL_NAME}\` skill`,
    );
  });

  /**
   * The user opt-out is the one route that must not be satisfied by inlining
   * instead: `skills.disabled` naming this reference, or the whole `bundled`
   * level turned off, has to remove the text rather than move it to a seat
   * that costs more per turn. Asserted with the Skill tool both present and
   * absent, because the opt-out outranks the lack of a route — that ordering
   * is the invariant, not an implementation detail of `bundled-reference.ts`.
   *
   * The heading check is what keeps the shape clean: with the section empty,
   * the description must not be left carrying `## Writing the prompt` over
   * nothing, nor the inline preamble.
   *
   * 日本語
   * ユーザーのオプトアウトは、代わりに inline 化することで満たしてはならない唯一のルート:
   * `skills.disabled` でこのリファレンスを名指しした場合や、`bundled` レベル全体をオフにした場合は、
   * テキストをよりターン単価の高い場所へ移すのではなく、取り除かなければならない。Skill ツールが
   * ある場合と無い場合の両方で検証するのは、オプトアウトが「到達経路が無い」ことより優先されるため —
   * その順序は不変条件（invariant）であり、`bundled-reference.ts` の実装詳細ではない。
   *
   * 見出しの検査が形をきれいに保つ: セクションが空のとき、説明文に中身の無い `## Writing the prompt`
   * 見出しや inline 用の前置きが残ってはならない。
   */
  it.each([
    ['a Skill tool is registered', true],
    ['no route to any skill exists', false],
  ])(
    'carries nothing when the user turned it off and %s',
    async (_, skills) => {
      const description = await agentDescription({
        skills,
        bundledDisabled: true,
      });

      expect(description).not.toContain(
        `load the \`${AGENT_DELEGATION_SKILL_NAME}\` skill`,
      );
      expect(description).not.toContain(
        'Skills cannot be loaded in this session',
      );
      expect(description).not.toContain('Never delegate understanding');
      expect(description).not.toContain('## Writing the prompt');
      // What must survive the opt-out, not only what it removes: a resident
      // block gated on the delegation surface would vanish for a user who
      // opted out while every negative assertion above stayed green.
      // 取り除かれるものだけでなく、オプトアウト後も残るべきものも検証する: 常駐ブロックが委任用の
      // 表示面（surface）に連動していたら、オプトアウトしたユーザーではそれが消えてしまい、しかも上の
      // 否定の検証はすべて緑のままになる。
      expect(description).toContain("Don't race");
      expect(description).toContain('## When to fork');
    },
  );

  /**
   * The other opt-out lever. Turning off the whole `bundled` level reaches
   * `getDisabledSkillLevels`; naming this reference in `skills.disabled`
   * reaches `isSkillEnabled`, which is a separate branch of
   * `resolveBundledReferenceRoute` and the one a user is far likelier to set.
   * Without this row the by-name branch had no coverage here at all, and a
   * drift in the name the production code probes would leave the reference in
   * every request while the user's opt-out silently stopped working. Mirrors
   * the by-name rows in `workflow-authoring-skill.test.ts`.
   *
   * 日本語
   * もう一つのオプトアウト手段。`bundled` レベル全体をオフにすると `getDisabledSkillLevels` に届き、
   * `skills.disabled` でこのリファレンスを名指しすると `isSkillEnabled` に届く。後者は
   * `resolveBundledReferenceRoute` の別分岐で、ユーザーが設定する可能性がずっと高い方である。
   * この行が無いと名前指定の分岐はここでまったくカバーされず、本番コードが問い合わせる名前がずれても、
   * リファレンスが毎リクエストに残り、ユーザーのオプトアウトが黙って効かなくなる。
   * `workflow-authoring-skill.test.ts` の名前指定の行と対になっている。
   */
  it.each([
    ['a Skill tool is registered', true],
    ['no route to any skill exists', false],
  ])('carries nothing when disabled by name and %s', async (_, skills) => {
    const description = await agentDescription({
      skills,
      skillDisabledByName: true,
    });

    expect(description).not.toContain(
      `load the \`${AGENT_DELEGATION_SKILL_NAME}\` skill`,
    );
    expect(description).not.toContain(
      'Skills cannot be loaded in this session',
    );
    expect(description).not.toContain('Never delegate understanding');
    expect(description).not.toContain('## Writing the prompt');
    // The surviving-anchor half as well. This is the lever a user is likelier
    // to set, and it carried no positive assertion at all.
    // 残る側の検証もここで行う。ユーザーが設定しやすいのはこちらの手段なのに、以前は肯定側の検証が一つも無かった。
    expect(description).toContain("Don't race");
    expect(description).toContain('## When to fork');
  });

  /**
   * One sentence left the description without arriving here, and this pins it
   * as a deliberate dedup rather than a loss. Base `agent.ts` also carried
   * "After launching an agent, do not fabricate or predict what it found
   * before it returns…"; the resident **Don't race** bullet already states the
   * same rule more strongly and stays in every shape, so keeping both would
   * have charged every request for the same instruction twice.
   *
   * Asserted in every shape, one per route and per opt-out lever, because the
   * surviving rule is the one that has to hold in each: were it ever gated
   * behind the reference, a session that never loads the skill would lose the
   * rule entirely.
   *
   * 日本語
   * 説明文から外れたのにここへは来なかった文が 1 つあり、これは損失ではなく意図的な重複排除だと
   * このテストで固定する。元の `agent.ts` には「エージェントを起動した後、戻ってくる前にその結果を
   * 捏造・予測しないこと…」という文もあった。常駐している **Don't race** の項目が同じルールをより強く述べ、
   * どの形でも残るので、両方残すと毎リクエストで同じ指示に二重に課金することになる。
   *
   * ルートごと・オプトアウト手段ごとの全形で検証するのは、残ったルールがそれぞれで成り立つ必要があるため:
   * もしそれがリファレンスの裏に置かれたら、スキルを読み込まないセッションではルールが完全に失われる。
   */
  it("keeps Don't race and drops the sentence it already covers", async () => {
    const dropped = 'do not fabricate or predict what it found';
    const surviving = 'Never fabricate or predict its results in any format';

    expect(skillProse()).not.toContain(dropped);
    for (const description of [
      await agentDescription(),
      await agentDescription({ skills: false }),
      await agentDescription({ bundledDisabled: true }),
      await agentDescription({ skillDisabledByName: true }),
    ]) {
      expect(description).not.toContain(dropped);
      expect(description).toContain(surviving);
    }
  });
});
