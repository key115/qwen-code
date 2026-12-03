/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { AgentTool } from './agent.js';
import { AGENT_DELEGATION_SKILL_NAME } from '../../skills/agent-delegation-skill.js';
import { readBundledReference } from '../../skills/bundled-reference.js';
import type { Config } from '../../config/config.js';
import type { SubagentManager } from '../../subagents/subagent-manager.js';
import type { SubagentConfig } from '../../subagents/types.js';
import { ToolMode } from '../code-mode.js';
import { ToolNames } from '../tool-names.js';

// 【補足】このファイルの役割: Agent ツール（./agent.ts の AgentTool、サブエージェントへ作業を委任する
// ツール）の「モデルに見える部分」の文字数予算（size budget）を固定するテスト。
// ツールの説明文（description）とパラメータスキーマ（JSON Schema）は LLM へのリクエストごとに
// 毎回送られるため、長くなるほどトークン消費・コストが毎ターン増える。そこで上限値を決めておき、
// 誰かが説明文を伸ばしたら必ずテストが落ちて「意図した増加か」を確認させる（ラチェット方式）。
// 説明文は実行時に組み立てられ、次の要素で長さが変わる:
// - サブエージェント一覧（refreshSubagents() が追加）
// - チーム機能（isAgentTeamEnabled()）や TODO 機能（isTodoWriteEnabled()）の任意ブロック
// - 委任ガイド（agent-delegation スキルの参照文書）を「ポインタ（Skill で読め）」で示すか
//   「本文をインライン展開」するか（../../skills/bundled-reference.ts が判定）
// 関連: workflow.test.ts（Workflow ツールの同様の予算テスト）。

/**
 * Per-turn size budgets for the Agent tool's model-visible surface.
 *
 * Every character of a tool's description and parameter schema is sent on
 * every request, so each has a budget — the discipline
 * `workflow.test.ts` already applies to the Workflow tool, under the same
 * reasoning quoted in `skills/workflow-authoring-skill.ts`: "only the turn
 * that actually writes a script needs it, while a tool description is paid
 * for on every turn."
 *
 * Agent needs this more than Workflow did, because its description is
 * assembled at runtime: `refreshSubagents()` appends the live subagent-type
 * catalogue, and two optional blocks come and go with
 * `isAgentTeamEnabled()` / `isTodoWriteEnabled()`. Nothing measured that,
 * so the surface could grow release over release without any signal (#12054).
 *
 * The budgets below are set from measurement plus a paragraph of headroom,
 * not from a target: one legitimate clause fits, a block of prose pasted
 * back does not. Raising one is a normal part of a change that adds
 * guidance — moving it without noticing is what this pins.
 *
 * 日本語
 * Agent ツールのうちモデルに見える部分の、ターンごとのサイズ予算。
 *
 * ツールの説明文とパラメータスキーマは 1 文字残らず毎リクエストで送られるため、それぞれに予算を設ける。
 * これは `workflow.test.ts` が Workflow ツールに既に課している規律と同じで、理由も
 * `skills/workflow-authoring-skill.ts` で述べられているとおり「スクリプトを実際に書くターンだけが
 * それを必要とするのに、ツール説明文のコストは毎ターン払われる」からである。
 *
 * Agent は Workflow 以上にこれが必要である。説明文が実行時に組み立てられるためで、
 * `refreshSubagents()` がその時点のサブエージェント種別の一覧を追記し、さらに 2 つの任意ブロックが
 * `isAgentTeamEnabled()` / `isTodoWriteEnabled()` に応じて付いたり外れたりする。これまで誰も
 * それを計測していなかったので、リリースのたびに何の兆候もなく肥大化しうる状態だった（#12054）。
 *
 * 以下の予算は目標値ではなく、実測値に段落 1 つ分の余裕を足して決めている。正当な一文なら収まるが、
 * 文章のかたまりを貼り戻すと収まらない。ガイダンスを追加する変更で予算を引き上げるのは普通のこと
 * であり、このテストが防ぎたいのは「気づかないうちに」増えることである。
 */

// 【補足】説明文のサブエージェント一覧に載せるためのテスト用サブエージェント定義 2 件
// （project レベルと user レベル）。filePath は実在しなくてよい（listSubagents はモック）。
const SUBAGENT_A: SubagentConfig = {
  name: 'file-search',
  description: 'Specialized agent for searching and analyzing files',
  systemPrompt: 'You are a file search specialist.',
  level: 'project',
  filePath: '/project/.qwen/agents/file-search.md',
};

const SUBAGENT_B: SubagentConfig = {
  name: 'code-review',
  description: 'Agent for reviewing code quality and best practices',
  systemPrompt: 'You are a code review specialist.',
  level: 'user',
  filePath: '/home/user/.qwen/agents/code-review.md',
};

// 【補足】計測する説明文の「形（shape）」を決めるオプション。buildTool() に渡し、
// 各項目の組み合わせで説明文の長さがどう変わるかを測る。
// - subagents: 一覧に載せるサブエージェント
// - team / todo: チーム機能・TODO 機能の任意ブロックを有効にするか
interface Shape {
  subagents?: SubagentConfig[];
  team?: boolean;
  todo?: boolean;
  /**
   * Whether the session can load a skill. A session that can gets a pointer
   * at the `agent-delegation` reference; one that cannot has the reference
   * inlined, the route whose description is largest for a session that has
   * not opted the reference out (#12054). Not a floor: `withheld` is smaller
   * than the pointer shape, and the optional blocks stack on either route.
   *
   * 日本語
   * セッションがスキルを読み込めるかどうか。読み込めるなら `agent-delegation` 参照文書への
   * ポインタ（参照案内）が載り、読み込めないなら参照文書がインライン展開される。後者は、参照を
   * オプトアウトしていないセッションで説明文が最も大きくなる経路である（#12054）。
   * ただし下限ではない: `withheld`（ユーザーがオプトアウトして省略）はポインタ形より小さく、
   * 任意ブロックはどちらの経路にも上乗せされる。
   */
  skills?: boolean;
  /**
   * Whether a `tools.eager` allowlist withholds the Skill tool's schema,
   * leaving it reachable through the tool_search + tool_call bridge. The
   * pointer then carries one bridge sentence.
   *
   * 日本語
   * `tools.eager` 許可リストによって Skill ツールのスキーマが初期送信から外され、
   * tool_search + tool_call の橋渡し（bridge）経由でしか呼べない状態かどうか。
   * その場合ポインタには橋渡しの使い方を説明する一文が加わる。
   */
  skillDeferred?: boolean;
  // 【補足】tool_search / tool_call / list_agents がレジストリに登録されているか。
  // 既定は skillDeferred と同じ値。skillDeferred=false かつ bridgeAvailable=true にすると、
  // 「橋渡しはあるが Skill は直接見える」通常のポインタ形を作れ、橋渡し文の差分計測に使う。
  bridgeAvailable?: boolean;
}

/**
 * Builds an AgentTool and waits for the async `refreshSubagents()` the
 * constructor kicks off, so `description` is the assembled one rather than
 * the placeholder passed to `super()`.
 *
 * 日本語
 * AgentTool を生成し、コンストラクタが開始する非同期の `refreshSubagents()` の完了を待つ。
 * これにより `description` が `super()` に渡された仮の文字列ではなく、組み立て済みのものになる。
 * 【補足】引数は分割代入（destructuring）+ 既定値で受け取っている。Java でいえばオプション
 * オブジェクトの各フィールドに既定値を入れてから使うのと同じ。Config と SubagentManager は
 * AgentTool が読むメソッドだけを持つ偽オブジェクト。
 */
async function buildTool({
  subagents = [SUBAGENT_A, SUBAGENT_B],
  team = false,
  todo = true,
  skills = true,
  skillDeferred = false,
  bridgeAvailable = skillDeferred,
}: Shape = {}): Promise<AgentTool> {
  const subagentManager = {
    listSubagents: vi.fn().mockResolvedValue(subagents),
    addChangeListener: vi.fn().mockReturnValue(() => {}),
    getAvailableModelGrades: vi.fn().mockReturnValue(new Map()),
  } as unknown as SubagentManager;

  const config = {
    getSubagentManager: () => subagentManager,
    getLlmClient: () => undefined,
    isAgentTeamEnabled: () => team,
    isTodoWriteEnabled: () => todo,
    // Declared rather than left absent: the resolver fails open on what it
    // cannot read, so an omitted `getToolMode` is indistinguishable from
    // `Direct` and an omitted `getVisibleTools` from "nothing is visible", and
    // the bridge row below would reach its route through two `undefined` reads
    // instead of through the shape it claims to measure.
    // 省略せず明示的に宣言している理由: 経路を判定する resolver は読めない値に対して
    // 「開いた側（fail open）」に倒れるため、`getToolMode` を省くと `Direct` と区別できず、
    // `getVisibleTools` を省くと「何も見えない」と区別できない。そうなると下の橋渡し行は、
    // 計測すると称している形ではなく、2 つの `undefined` 読み取りを経由してその経路に到達してしまう。
    getToolMode: () => ToolMode.Direct,
    getVisibleTools: () => new Set<string>(),
    // The delegation reference's route, as `bundled-reference.ts` reads it: a
    // skill manager plus a registered Skill tool means the description
    // carries a pointer, and their absence means it carries the reference.
    // `bundled-reference.ts` が読むのと同じ形で委任参照文書の経路を決める: スキルマネージャーと
    // 登録済みの Skill ツールがあれば説明文はポインタを載せ、無ければ参照文書本体を載せる。
    // 【補足】`...(cond ? {...} : {})` は条件に応じてプロパティ群を追加するスプレッド構文。
    // isPermissionDeferred は「Skill ツールが遅延（橋渡し経由）扱いか」を返す。
    ...(skills
      ? {
          getSkillManager: () => ({}),
          getToolRegistry: () => ({
            getAllToolNames: () => [
              ToolNames.AGENT,
              ToolNames.SKILL,
              ...(bridgeAvailable
                ? [
                    ToolNames.TOOL_SEARCH,
                    ToolNames.TOOL_CALL,
                    ToolNames.LIST_AGENTS,
                  ]
                : []),
            ],
            isPermissionDeferred: (name: string) =>
              skillDeferred && name === ToolNames.SKILL,
          }),
        }
      : {}),
  } as unknown as Config;

  const tool = new AgentTool(config);
  await tool.refreshSubagents();
  return tool;
}

// 【補足】スキーマから指定パラメータの description 文字列を取り出す。存在しなければ例外。
function paramDescription(tool: AgentTool, name: string): string {
  const schema = tool.schema.parametersJsonSchema as {
    properties: Record<string, { description?: string }>;
  };
  // No `?? ''` fallback: a budget row must fail when the parameter it names
  // is renamed or stops being declared, not pass on an empty string. Every
  // name in the lists below is present in the shape that list measures, so
  // this throws only when a row has gone stale.
  // `?? ''` で空文字に逃がさない: 予算行が指すパラメータが改名・削除されたときは、空文字で
  // 合格するのではなく失敗すべきだから。下のリストの名前はどれも、そのリストが計測する形に
  // 存在するので、ここで例外になるのは行が古くなった（stale）ときだけである。
  const description = schema.properties[name]?.description;
  if (description === undefined) {
    throw new Error(`agent schema has no budgeted parameter "${name}"`);
  }
  return description;
}

/** Whitespace runs collapsed to one space, so re-flowed prose still matches. （連続する空白・改行を 1 つの空白にまとめる。折り返し位置が変わった文章でも一致判定できるようにするため） */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ');
}

/** What the model is actually charged for: description plus the schema. （モデルに実際に課金される量: 説明文 + JSON 化したスキーマの文字数） */
function surfaceLength(tool: AgentTool): number {
  return (
    tool.description.length +
    JSON.stringify(tool.schema.parametersJsonSchema).length
  );
}

describe('AgentTool per-turn size budgets', () => {
  // 【補足】Agent ツールは既定で遅延ツール（shouldDefer=true: 初期のツール一覧には載らず
  // ToolSearch で見つけて使う）であることを確認する。あわせて、Skill が橋渡し経由になる形でだけ
  // 「list_agents が見えなければ tool_search → tool_call で呼べ」という Direct モード向けの案内文が
  // 付くことを確認する（不要な形で付くと毎ターン無駄な文字数になる）。
  it('keeps the refreshed agent declaration deferred by default', async () => {
    const tool = await buildTool();
    expect(tool.shouldDefer).toBe(true);
    expect(tool.alwaysLoad).toBe(false);
    expect(tool.description).not.toContain('In Direct mode:');
    const bridgedTool = await buildTool({ skillDeferred: true });
    expect(bridgedTool.description).toContain(
      'In Direct mode: If the list_agents tool is not in your tool list, review its schema with `tool_search` and then invoke it with `tool_call`.',
    );
  });

  // 【補足】遅延ツールは説明文の 1 行目が ToolSearch の検索結果に要約として出る（【推測】）ため、
  // モデルが Agent を見つけて使う判断ができる具体的な文になっていることを完全一致で固定する。
  it('keeps the deferred summary specific enough to discover Agent', async () => {
    const tool = await buildTool();
    expect(tool.description.split('\n')[0]).toBe(
      'Delegate complex, independent work to specialized agents for explicit parallel requests or broad codebase research that clearly needs more than 3 searches.',
    );
  });

  it('keeps the description within its budget in the default shape', async () => {
    // Two subagents, team off, todo on, a pointer at the delegation
    // reference. The catalogue itself is covered by the proportional-growth
    // test below. Measured at 7,386 characters, down from 9,730 before the
    // prompt-writing guidance moved into the bundled skill (#12054).
    // 既定の形: サブエージェント 2 件、チーム無効、TODO 有効、委任参照文書へのポインタ。
    // 一覧部分そのものは下の「比例増加」テストで扱う。実測 7,386 文字。プロンプトの書き方ガイダンスが
    // 同梱スキルへ移る前は 9,730 文字だった（#12054）。
    const tool = await buildTool();
    expect(tool.description.length).toBeLessThanOrEqual(7_750);
  });

  it('keeps the description within its budget when the Skill tool is behind the bridge', async () => {
    // A `tools.eager` allowlist withholds the Skill tool's schema; the
    // pointer grows by the one-sentence tool_search + tool_call bridge note.
    // Measured at 7,504 — 118 more than the plain pointer. A separate row so
    // the bridge sentence's own growth is visible, not absorbed into the
    // pointer row's headroom.
    // `tools.eager` 許可リストが Skill ツールのスキーマを外す形。ポインタに tool_search + tool_call の
    // 橋渡し説明が一文増える。実測 7,504 で、通常のポインタより 118 多い。別の行にしているのは、
    // 橋渡し文自体の増加をポインタ行の余裕に吸収させず、見えるようにするため。
    const tool = await buildTool({ skillDeferred: true });
    expect(tool.description.length).toBeLessThanOrEqual(7_900);
    // The bridge sentence is the only difference from the pointer shape, so
    // assert the delta too: a reworded or duplicated bridge sentence moves it.
    // 橋渡し文だけがポインタ形との違いなので、差分も検証する: 言い換えや重複があれば差分が動く。
    const pointer = await buildTool({ bridgeAvailable: true });
    const bridge = tool.description.length - pointer.description.length;
    // Floored as well as capped, and both bounds are load-bearing: a resolver
    // change that stops emitting the bridge sentence lands this delta at 0,
    // which the ceiling alone passes, and the row would keep reporting green
    // while measuring the pointer shape instead of the bridge one.
    // 上限だけでなく下限も設けており、両方が意味を持つ: resolver の変更で橋渡し文が出なくなると
    // 差分は 0 になり、上限だけなら合格してしまう。その場合この行は橋渡し形ではなくポインタ形を
    // 測りながら緑のまま報告し続けることになる。
    expect(bridge).toBeGreaterThanOrEqual(100);
    expect(bridge).toBeLessThanOrEqual(160);
  });

  it('keeps the description within its budget with no subagents configured', async () => {
    // The skeleton on its own — the catalogue collapses to a one-line
    // "no subagents are configured" placeholder. Measured at 7,083.
    // 骨格のみの形 — 一覧は「サブエージェント未設定」を示す 1 行のプレースホルダーに縮む。実測 7,083。
    const tool = await buildTool({ subagents: [], todo: false });
    expect(tool.description.length).toBeLessThanOrEqual(7_450);
  });

  it('keeps the description within its budget with every optional block on', async () => {
    // Team coordination guidance and the todo clause both present.
    // Measured at 8,370.
    // チーム連携ガイダンスと TODO の一文が両方入った形。実測 8,370。
    const tool = await buildTool({ team: true, todo: true });
    expect(tool.description.length).toBeLessThanOrEqual(8_750);
  });

  /**
   * The largest route a session that has not opted out can land on, and the
   * shape no setting turns into a pointer: a pointer there would send the
   * model at something it cannot reach. Budgeted separately — and above the
   * pointer shape — so growth in the skill body is visible here.
   *
   * Two things this row is not. It is not the worst case: `teamGuidance` and
   * the todo clause are independent insertions, so they stack on the inlined
   * reference rather than trade places with it, and that shape is 984
   * characters larger (11,396 — its own row below). And it is not a floor
   * nothing can go under: a user opt-out routes to `withheld`, which renders
   * the section empty and measures 7,192, below even the pointer shape's
   * 7,386. What is true of it is that no setting makes it a pointer.
   *
   * 日本語
   * オプトアウトしていないセッションが取りうる最大の経路であり、どの設定でもポインタに変わらない形。
   * ここでポインタにすると、モデルを到達できないもの（読み込めないスキル）へ誘導してしまう。
   * ポインタ形とは別に、より高い予算で計測しているので、スキル本文の増加がここに現れる。
   *
   * この行が「そうではない」ものが 2 つある。まず最悪ケースではない: `teamGuidance` と TODO の一文は
   * 独立した挿入なので、インライン参照と入れ替わるのではなく上に積み重なり、その形は 984 文字大きい
   * （11,396 — 下に専用の行がある）。次に、何も下回れない下限でもない: ユーザーがオプトアウトすると
   * `withheld` 経路になり、セクションは空で 7,192 となり、ポインタ形の 7,386 よりも小さい。
   * 確かに言えるのは、どの設定でもこれがポインタにはならないということである。
   */
  it('keeps the description within its budget when the reference is inlined', async () => {
    // Default shape, no route to any skill. Measured at 10,412 — 682 more
    // than the description carried before the move: 127 for the inline
    // preamble and its separator, 265 for the reference's own title and
    // framing paragraph, and 465 for the definition-outranks-the-prompt rule
    // with its blank line, less 175 because the relocated prose itself
    // renders shorter here than it did in the description's bullet list.
    // That rule is new text rather than relocated text, and it costs a
    // pointer-shaped session nothing, because only this shape carries the
    // reference body at all.
    // 既定の形で、どのスキルへの経路も無い。実測 10,412 で、移動前の説明文より 682 多い。内訳は、
    // インライン用の前置きと区切りに 127、参照文書自身のタイトルと導入段落に 265、
    // 「定義はプロンプトより優先する」ルールと空行に 465、そこから移設した文章自体がここでは説明文の
    // 箇条書きだった頃より短く描画される分の 175 を引いたもの。このルールは移設ではなく新規の文章だが、
    // ポインタ形のセッションには一切コストがかからない。参照本文を載せるのはこの形だけだからである。
    const tool = await buildTool({ skills: false });
    expect(tool.description.length).toBeLessThanOrEqual(10_750);
  });

  it('keeps the description within its budget when every block is on and the reference is inlined', async () => {
    // The actual worst case, and the one nothing bounded before: 10,412 for
    // the inlined reference, which already carries the todo clause, plus 984
    // for the team guidance — measured at 11,396. That is above both the
    // 10,710 the all-blocks-on shape measured and the 11,200 it was budgeted
    // at before the move, which is why the optional blocks and the delegation
    // route have to be measured together rather than each against the default
    // shape. The blocks' own deltas are bounded above, so this row and the
    // pointer-shape rows do not leave a gap between them.
    // 本当の最悪ケースで、以前は何も上限を設けていなかった形: TODO の一文を既に含むインライン参照の
    // 10,412 に、チームガイダンスの 984 を足して実測 11,396。これは全ブロック有効形の実測 10,710 とも、
    // 移動前にそれに設けていた予算 11,200 とも上回る。だからこそ任意ブロックと委任経路は、それぞれを
    // 既定の形と比べるのではなく、組み合わせて計測しなければならない。ブロック自体の差分は上の行で
    // 上限が決まっているので、この行とポインタ形の行の間に穴は残らない。
    const tool = await buildTool({ team: true, todo: true, skills: false });
    expect(tool.description.length).toBeLessThanOrEqual(11_770);
  });

  /**
   * The point of the move: a session that can load the skill pays a pointer
   * instead of the reference, on every request.
   *
   * Pinned on the mechanism rather than on a magnitude. A gap floor cannot
   * detect the regression it names: guidance pasted back into the description
   * grows both shapes together, so the gap barely moves and the pointer's
   * 7,750 row is what fires — while the one change that reaches a gap floor on
   * its own is a legitimate trim of the reference, which the row's own message
   * then blames on the description. What has to fail loudly is the reference
   * body turning up in the pointer shape.
   *
   * 日本語
   * この移動の目的: スキルを読み込めるセッションは、毎リクエストで参照文書本体ではなくポインタだけを払う。
   *
   * 大きさ（差の量）ではなく仕組みそのものを固定する。差分の下限では、その名が示す退行を検出できない:
   * ガイダンスが説明文に貼り戻されると両方の形が一緒に大きくなるので差はほとんど動かず、反応するのは
   * ポインタ形の 7,750 の行のほうになる。逆に差分の下限だけに引っかかるのは参照文書の正当な削減であり、
   * その行のメッセージは誤って説明文のせいにしてしまう。大きな音を立てて失敗すべきなのは、
   * 参照本文がポインタ形に現れることである。
   */
  it('keeps the reference body out of the pointer and in the inlined description', async () => {
    const [pointer, inlined] = await Promise.all([
      buildTool(),
      buildTool({ skills: false }),
    ]);
    // Read from the reference itself rather than spelled out as a literal, so
    // that editing the skill body — the normal thing to do to it — does not
    // turn this row red. What is pinned is the wiring: the inline shape carries
    // the body, and the pointer shape carries none of it.
    // リテラルで書き写すのではなく参照文書そのものから読み取る。スキル本文を編集するのは普通のことで、
    // そのたびにこの行が赤くならないようにするため。固定しているのは配線（wiring）、つまり
    // インライン形は本文を持ち、ポインタ形は本文を一切持たないことである。
    const reference = readBundledReference(AGENT_DELEGATION_SKILL_NAME);
    if (!reference) {
      throw new Error('the agent-delegation reference is unreadable');
    }
    const body = reference.body.trim();
    expect(inlined.description).toContain(body);
    // Paragraph by paragraph, not just as a whole: one paragraph pasted back is
    // the realistic regression, and at under the 364 characters of headroom the
    // pointer row leaves it would slip past every magnitude budget above. The
    // length floor keeps the shared `## Writing the prompt` heading — which the
    // pointer legitimately carries — out of the check. The count floor is
    // deliberately loose: it exists so an emptied or restructured body cannot
    // make the loop vacuous, and must not trip on a legitimate trim.
    // 全体だけでなく段落ごとにも確認する: 現実的な退行は 1 段落の貼り戻しであり、ポインタ行が残す
    // 364 文字の余裕より小さければ、上のどの大きさ予算もすり抜けてしまう。長さの下限（40 文字）は、
    // ポインタも正当に持つ共通見出し `## Writing the prompt` をチェックから外すためのもの。
    // 個数の下限はわざと緩くしている: 本文が空になったり構造が変わったりしてループが空回り
    // （何も検査しない）しないようにするためのもので、正当な削減で落ちてはならない。
    const paragraphs = body
      .split('\n\n')
      .map((paragraph) => paragraph.trim())
      .filter((paragraph) => paragraph.length >= 40);
    expect(paragraphs.length).toBeGreaterThan(3);
    // Collapsed on both sides, for the comparison only: SKILL.md hard-wraps
    // its paragraphs while `agent.ts` writes prose as single unwrapped lines,
    // so a paste-back in the destination file's own style has no newline to
    // match and a raw comparison waves it through. Both floors above still run
    // on the uncollapsed paragraph, so neither side collapses into a fragment
    // too short to mean anything.
    // 比較のためだけに両側の空白をまとめる: SKILL.md は段落を固定幅で折り返すが、`agent.ts` は文章を
    // 折り返さない 1 行で書くので、移設先ファイルの書き方で貼り戻されると一致する改行が無く、
    // そのまま比較すると見逃してしまう。上の 2 つの下限は空白をまとめる前の段落に対して評価するので、
    // どちらの側も意味を成さないほど短い断片にはならない。
    const collapsedPointer = collapseWhitespace(pointer.description);
    for (const paragraph of paragraphs) {
      expect(collapsedPointer).not.toContain(collapseWhitespace(paragraph));
    }
    // The direction, kept as a record rather than as the gate.
    // 大小関係（インライン形 > ポインタ形）は、合否の主条件ではなく記録として残している。
    expect(inlined.description.length).toBeGreaterThan(
      pointer.description.length,
    );
  });

  // The two optional blocks are the part a reader can lose track of,
  // because neither is visible in the default shape.
  // 2 つの任意ブロックは、どちらも既定の形では見えないため、読み手が把握しそこねやすい部分である。
  // 【補足】有効/無効の 2 形を作って説明文の長さの差を取り、ブロック単体の大きさとして予算と比べる。
  // 差 > 0 も確認するのは、フラグが効かなくなった（ブロックが常に出る/出ない）ことも検出するため。
  it('keeps the team guidance block within its budget', async () => {
    const [withTeam, withoutTeam] = await Promise.all([
      buildTool({ team: true }),
      buildTool({ team: false }),
    ]);
    const block = withTeam.description.length - withoutTeam.description.length;
    expect(block).toBeGreaterThan(0);
    expect(block).toBeLessThanOrEqual(1_100);
  });

  it('keeps the todo guidance block within its budget', async () => {
    const [withTodo, withoutTodo] = await Promise.all([
      buildTool({ todo: true }),
      buildTool({ todo: false }),
    ]);
    const block = withTodo.description.length - withoutTodo.description.length;
    expect(block).toBeGreaterThan(0);
    expect(block).toBeLessThanOrEqual(350);
  });

  /**
   * The catalogue is the one part of this surface with no upper bound: it
   * grows with every subagent a project, user, or extension registers, and
   * each refresh calls `llmClient.setTools()`, which rewrites the tool
   * declarations at the front of the prompt prefix.
   *
   * A budget cannot cap it without capping how many agents a user may
   * define. What can be pinned is that an entry costs only its own
   * rendered line — so growth stays proportional to the roster rather than
   * to per-entry prose added later.
   *
   * 日本語
   * 一覧はこの面の中で唯一上限が無い部分である: プロジェクト・ユーザー・拡張機能がサブエージェントを
   * 登録するたびに伸び、更新のたびに `llmClient.setTools()` が呼ばれて、プロンプト接頭辞（prefix）の
   * 先頭にあるツール宣言を書き換える（＝プロンプトキャッシュも効かなくなる）。
   *
   * 予算で上限を設けると、ユーザーが定義できるエージェント数を制限することになってしまう。
   * 固定できるのは「1 エントリのコストはそのエントリの描画行だけ」ということ。これにより増加量は
   * 後から 1 件ごとに足された文章ではなく、登録数に比例したままになる。
   * 【補足】具体例: 2 件目 code-review を足したときの差分が、ちょうど
   * "\n- **code-review**: Agent for reviewing..." の文字数と等しいことを検証する。
   */
  it('charges a subagent entry only its own rendered line', async () => {
    const [one, two] = await Promise.all([
      buildTool({ subagents: [SUBAGENT_A] }),
      buildTool({ subagents: [SUBAGENT_A, SUBAGENT_B] }),
    ]);
    const rendered = `\n- **${SUBAGENT_B.name}**: ${SUBAGENT_B.description}`;
    expect(two.description.length - one.description.length).toBe(
      rendered.length,
    );
  });

  // Parameter descriptions are declared statically in the constructor, so
  // these budgets are flat. This is every parameter the *default* shape
  // declares — the next test pins that — with two deliberate omissions from
  // the other shapes: `model`, added only when `getAvailableModelGrades()` is
  // non-empty (this fixture leaves it empty), and `name` /
  // `plan_mode_required` / `read_only`, declared only when
  // `isAgentTeamEnabled()`.
  // パラメータの説明はコンストラクタで静的に宣言されるので、これらの予算は形によらず一定である。
  // ここに挙げるのは *既定の形* が宣言するすべてのパラメータ（次のテストがそれを固定する）で、
  // 他の形からは意図的に 2 種類を除いている: `model` は `getAvailableModelGrades()` が空でない時だけ
  // 追加される（このフィクスチャでは空）、`name` / `plan_mode_required` / `read_only` は
  // `isAgentTeamEnabled()` の時だけ宣言される。
  // 【補足】各要素は [パラメータ名, 説明文の最大文字数] のタプル（Array<[string, number]>）。
  const DEFAULT_SHAPE_PARAM_BUDGETS: Array<[string, number]> = [
    ['run_in_background', 850],
    ['fork_tools', 600],
    ['working_dir', 600],
    ['isolation', 350],
    ['fork_turns', 320],
    ['fork_profile', 250],
    ['todo_id', 180],
    ['subagent_type', 150],
    ['description', 100],
    ['prompt', 100],
  ];

  it.each<[string, number]>(DEFAULT_SHAPE_PARAM_BUDGETS)(
    'keeps the %s parameter description within its budget',
    async (name, budget) => {
      const tool = await buildTool();
      expect(paramDescription(tool, name).length).toBeLessThanOrEqual(budget);
    },
  );

  /**
   * The rows above are only a ratchet if they cover the shape they measure:
   * a parameter added to the schema and left off the list would grow the
   * request with no row noticing, which is the failure this file exists to
   * prevent (#12054).
   *
   * 日本語
   * 上の行がラチェットとして機能するのは、計測対象の形を網羅している場合だけである: スキーマに
   * 追加されたのにリストから漏れたパラメータは、どの行にも気づかれずにリクエストを大きくする。
   * それこそがこのファイルが防ごうとしている失敗である（#12054）。
   */
  it('budgets every parameter the default shape declares', async () => {
    const tool = await buildTool();
    const schema = tool.schema.parametersJsonSchema as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties).sort()).toEqual(
      DEFAULT_SHAPE_PARAM_BUDGETS.map(([name]) => name).sort(),
    );
  });

  /**
   * `run_in_background`'s teammate half is about the `name` parameter,
   * which is only declared when `isAgentTeamEnabled()`. It used to be sent
   * unconditionally, so a default install paid 341 characters explaining
   * how to combine this parameter with one it had not been given — the same
   * shape as a prompt naming a tool the model was not offered (#12032).
   *
   * Asserting the exact delta rather than a bound: the note either tracks
   * the flag or it does not.
   *
   * 日本語
   * `run_in_background` の後半（チームメイトに関する部分）は `name` パラメータについての説明だが、
   * `name` は `isAgentTeamEnabled()` の時しか宣言されない。以前は常に送られていたため、既定の
   * インストールでも、与えられていないパラメータとの組み合わせ方の説明に 341 文字を払っていた。
   * これは、提供されていないツールの名前をプロンプトに書くのと同じ形の問題である（#12032）。
   *
   * 範囲ではなく正確な差分を検証する: 注記はフラグに連動しているか、していないかのどちらかだから。
   */
  it('appends the teammate note only when the team feature is on', async () => {
    const [withTeam, withoutTeam] = await Promise.all([
      buildTool({ team: true }),
      buildTool({ team: false }),
    ]);
    const off = paramDescription(withoutTeam, 'run_in_background');
    const on = paramDescription(withTeam, 'run_in_background');

    expect(off).not.toContain('Named teammates');
    expect(on).toContain('Named teammates');
    expect(on.length - off.length).toBe(341);
    // What must survive the gating: the rules that hold either way. Between
    // this list and the `Set to false` / `interactive fork` assertions in
    // agent.test.ts, every sentence of RUN_IN_BACKGROUND_DESCRIPTION is now
    // pinned. The headless-fork clause was the one no test named: deleting
    // it from the constant left every suite green and this 341 delta
    // unchanged, because both arms shrink together.
    // 出し分けの後も残らなければならないのは、どちらの場合でも成り立つルールである。このリストと
    // agent.test.ts の `Set to false` / `interactive fork` の検証を合わせて、RUN_IN_BACKGROUND_DESCRIPTION の
    // 全文が固定されたことになる。ヘッドレス fork の一文はどのテストも名指ししていなかったもので、
    // 定数から削除してもすべてのテストが緑のまま、この 341 の差分も変わらなかった。両側が一緒に縮むからである。
    for (const clause of [
      'explicit value > definition background > agents.defaultBackground (true: background, false: foreground; default: true)',
      'headless forks always run in the background',
      'Nested agents run in the foreground',
      'Unnamed caller-owned working_dir launches run in the foreground',
      'A configured default comes from a subagent definition',
    ]) {
      expect(off).toContain(clause);
      expect(on).toContain(clause);
    }
  });

  // 【補足】チーム機能有効時の run_in_background 説明文（チームメイト注記付き）にも上限を設ける。
  // 上の DEFAULT_SHAPE_PARAM_BUDGETS はチーム無効の形しか測らないため。
  it('keeps run_in_background within its budget with the team note on', async () => {
    const tool = await buildTool({ team: true });
    expect(
      paramDescription(tool, 'run_in_background').length,
    ).toBeLessThanOrEqual(1_200);
  });

  /**
   * The default-shape total is kept as a separate assertion because the
   * description and schema can trade places without either per-part budget
   * noticing. Optional blocks have their own bounds above.
   *
   * 日本語
   * 既定の形の合計を別の検証にしているのは、説明文とスキーマの間で文字数が移動しても、
   * 個別の予算ではどちらも気づかない場合があるからである。任意ブロックには上で個別の上限がある。
   */
  it('keeps the whole model-visible surface within its budget', async () => {
    // Description plus serialized schema, default shape. Measured at 11,030
    // characters (7,386 + 3,644): 13,374 before the prompt-writing guidance
    // moved into the bundled `agent-delegation` skill (#12054), and before
    // that higher still, with the teammate-only guidance sent to sessions
    // without teams.
    // 説明文 + シリアライズしたスキーマ、既定の形。実測 11,030 文字（7,386 + 3,644）。
    // プロンプトの書き方ガイダンスが同梱の `agent-delegation` スキルへ移る前は 13,374（#12054）、
    // さらにその前は、チーム専用ガイダンスがチームの無いセッションにも送られていたのでもっと大きかった。
    const tool = await buildTool();
    expect(surfaceLength(tool)).toBeLessThanOrEqual(11_750);
  });

  /**
   * The row above measures the pointer shape, which is what almost every
   * session sends — so on its own it would leave the inline route's surface,
   * which §5 of the design doc lists as a row of its own, unbounded here.
   * The inline surface is *above* the 13,374 every session paid before this
   * PR: a reference that cannot be loaded costs more per turn than the prose
   * it replaced did. That is the deliberate price for reaching skill-less
   * sessions at all, and it is bounded here rather than only described there.
   *
   * 日本語
   * 上の行はポインタ形（ほぼすべてのセッションが送る形）を計測するので、それだけではインライン経路の
   * 全体量が上限なしのままになる。設計文書の §5 はこれを独立した行として挙げている。
   * インライン形の全体量は、この PR 以前にすべてのセッションが払っていた 13,374 *より大きい*:
   * 読み込めない参照文書は、置き換えた元の文章よりもターンあたりのコストが高い。それはスキルを
   * 使えないセッションにも届けるための意図的な代償であり、設計文書で説明するだけでなくここで上限を設ける。
   */
  it('keeps the whole model-visible surface within its budget when the reference is inlined', async () => {
    // Measured at 14,056 (10,412 description + 3,644 schema). The team shape
    // sits 2,331 above this — 984 of description plus 1,347 of schema for the
    // three parameters `isAgentTeamEnabled()` declares — so it gets its own
    // surface row below instead of being left to the per-part rows: none of
    // them bounds that schema half.
    // 実測 14,056（説明文 10,412 + スキーマ 3,644）。チーム形はこれより 2,331 大きい —
    // 説明文 984 と、`isAgentTeamEnabled()` が宣言する 3 つのパラメータ分のスキーマ 1,347 —
    // ので、個別の行に任せず下に専用の全体量の行を設けている。個別の行はどれもそのスキーマ部分を制限しない。
    const tool = await buildTool({ skills: false });
    expect(surfaceLength(tool)).toBeLessThanOrEqual(14_430);
  });

  it('keeps the whole model-visible surface within its budget when team and inline stack', async () => {
    // The largest surface this PR creates, measured at 16,387 (11,396
    // description + 4,991 schema) — above both the 14,430 the row before it
    // bounds and the 13,374 every session paid before the move. No per-part
    // row reaches it: `name`, `plan_mode_required` and `read_only` are
    // declared only when `isAgentTeamEnabled()`, so they are deliberately
    // absent from DEFAULT_SHAPE_PARAM_BUDGETS (the ratchet row compares the
    // team-off shape), and the description rows never see the schema at all.
    // この PR が生む最大の全体量で、実測 16,387（説明文 11,396 + スキーマ 4,991）。前の行が制限する
    // 14,430 も、移動前にすべてのセッションが払っていた 13,374 も上回る。個別の行はここに届かない:
    // `name`・`plan_mode_required`・`read_only` は `isAgentTeamEnabled()` の時だけ宣言されるので
    // DEFAULT_SHAPE_PARAM_BUDGETS から意図的に外されており（網羅チェックの行はチーム無効形と比較する）、
    // 説明文の行はスキーマをまったく見ないからである。
    const tool = await buildTool({ team: true, todo: true, skills: false });
    expect(surfaceLength(tool)).toBeLessThanOrEqual(16_760);
  });
});
