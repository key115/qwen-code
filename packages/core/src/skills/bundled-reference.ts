/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview How a tool reaches a bundled reference skill in this session.
 *
 * Long guidance that only one turn in a session needs — how to write a
 * workflow script, how to brief a subagent — belongs in a bundled skill rather
 * than in a tool description, because a description is paid for on every turn
 * while a skill body is paid for when it is loaded. That trade only works if
 * the tool knows which of four situations it is in:
 *
 * - The model can load the skill. Point at it.
 * - The Skill tool's schema can be withheld by a `tools.eager` allowlist, so
 *   the model reaches it through the tool_search + tool_call bridge. Point at
 *   it and say so.
 * - The model has no route to any skill (skills are off, the Skill tool is
 *   denied, or it is deferred with no tool_search + tool_call bridge to reach
 *   it). Inline the reference, or the guidance reaches nobody.
 * - The user turned this reference off, by name or by disabling the whole
 *   bundled level. Carry neither: inlining would put back, at a higher
 *   per-turn price, exactly the text they asked to remove.
 *
 * Extracted from the `workflow-authoring` implementation (#11013) when the
 * Agent tool needed the same decision (#12054), so the two cannot drift.
 * Each tool decides once, when it is constructed, and records the answer.
 *
 * 日本語
 * あるツールが、このセッションで同梱（bundled）リファレンススキルにどう到達するかを決める。
 *
 * セッション中の 1 ターンだけが必要とする長いガイダンス（workflow スクリプトの書き方、
 * サブエージェントへの指示の出し方など）は、ツール説明文ではなく同梱スキルに置くべきである。
 * 説明文は毎ターンコストがかかるが、スキル本文はロードしたときにだけコストがかかるからだ。
 * ただしこのトレードオフが成立するのは、ツールが次の 4 つの状況のどれにいるかを知っている場合だけ:
 *
 * - モデルがスキルをロードできる → スキルを案内する。
 * - `tools.eager` 許可リストで Skill ツールのスキーマが隠され得るので、モデルは
 *   tool_search + tool_call のブリッジ経由で到達する → スキルを案内し、その経路も伝える。
 * - モデルがどのスキルにも到達できない（スキル無効、Skill ツールが拒否されている、
 *   または遅延ロードされているのに tool_search + tool_call ブリッジがない）→
 *   リファレンスをインライン展開する。そうしないとガイダンスが誰にも届かない。
 * - ユーザーがこのリファレンスを、名前指定または bundled レベル全体の無効化によって
 *   オフにした → どちらも載せない。インライン展開すると、削除を求められたテキストを
 *   より高い毎ターンのコストで戻すことになる。
 *
 * `workflow-authoring` の実装（#11013）から、Agent ツールが同じ判定を必要としたとき
 * （#12054）に切り出したもので、2 つがずれないようにしている。
 * 各ツールは構築時に一度だけ判定し、その結果を記録しておく。
 */

// 【補足】このファイルの役割: 同梱スキル（packages/core/src/skills/bundled/<name>/SKILL.md）を
// 「ツール説明文にどう載せるか」を判定する共通ロジック。
// 主な利用者:
// - agent-delegation-skill.ts（Agent ツール packages/core/src/tools/agent/agent.ts 用）
// - workflow-authoring-skill.ts（Workflow ツール packages/core/src/tools/workflow/workflow.ts 用）
// - packages/core/src/core/workflow-intent.ts（毎ターンのリマインダーで isToolHiddenBehindToolSearch を使う）
// 用語: route（到達経路）は「スキルとして届くか」の判定、surface（見せ方）は route に
// 「SKILL.md が実際に読めるか」を加味した、説明文に何を書くかの判定。

import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import type { Config } from '../config/config.js';
import { ToolMode } from '../tools/code-mode.js';
import { ToolNames } from '../tools/tool-names.js';
import { parseSkillContent } from './skill-load.js';
import { resolveBundleDir } from '../utils/bundlePaths.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('BUNDLED_REFERENCE');

/** A bundled reference as the Skill tool would load it. （Skill ツールがロードするのと同じ形の同梱リファレンス） */
export interface BundledReference {
  /** Markdown body, frontmatter stripped. （フロントマターを除いた Markdown 本文） */
  body: string;
  /** Directory holding `SKILL.md`, the base for relative paths in the body. （`SKILL.md` を含むディレクトリ。本文中の相対パスの基準） */
  baseDir: string;
}

/**
 * Read at most once per skill per process: the file ships with the build and
 * cannot change under a running process. `null` = attempted and unreadable.
 *
 * No reset seam: a test that needs a different file resets the module registry
 * (`vi.resetModules()` plus a `node:fs` mock), which is also the only way to
 * exercise the read failing rather than a substituted function.
 *
 * 日本語
 * スキルごと・プロセスごとに最大 1 回だけ読む: ファイルはビルドに同梱されており、
 * 実行中のプロセスの下で変わることはない。値が `null` なら「読もうとしたが読めなかった」。
 *
 * リセット用の口は用意していない: 別のファイルが必要なテストはモジュールレジストリを
 * リセットする（`vi.resetModules()` と `node:fs` のモック）。これは、関数を差し替えるのではなく
 * 実際に読み込みを失敗させて検証する唯一の方法でもある。
 *
 * 【補足】Map の値が undefined（未読）/ null（読めなかった）/ BundledReference（読めた）の
 * 3 状態を区別している点に注意。null もキャッシュするので、失敗時も再読込しない。
 */
const cache = new Map<string, BundledReference | null>();

// 【補足】resolveBundleDir（packages/core/src/utils/bundlePaths.ts）は、esbuild のチャンク分割で
// モジュールが dist/chunks/ 配下に置かれても dist/ を基準にできるよう、末尾の chunks を取り除く。
/** Where a bundled reference lives, in both a source tree and a build. （ソースツリーでもビルド成果物でも使える、同梱リファレンスの場所） */
function referencePath(skillName: string): string {
  return path.join(
    resolveBundleDir(import.meta.url),
    'bundled',
    skillName,
    'SKILL.md',
  );
}

/**
 * A bundled reference's body, or `null` when it cannot be read.
 *
 * Synchronous on purpose: the tools that need it build their descriptions in a
 * constructor. Never throws — a build that somehow shipped without the file
 * must still construct its tools.
 *
 * 日本語
 * 同梱リファレンスの本文を返す。読めなければ `null`。
 *
 * 意図的に同期処理にしている: これを必要とするツールは説明文をコンストラクタ内で組み立てるため
 * （コンストラクタでは await できない）。例外は投げない — 万一ファイルなしで出荷されたビルドでも
 * ツールの構築は成功しなければならない。
 *
 * 【補足】parseSkillContent（skill-load.ts）で YAML フロントマターを解析・除去して本文だけを取り出す。
 */
export function readBundledReference(
  skillName: string,
): BundledReference | null {
  const cached = cache.get(skillName);
  if (cached !== undefined) return cached;
  let reference: BundledReference | null = null;
  try {
    const filePath = referencePath(skillName);
    const parsed = parseSkillContent(readFileSync(filePath, 'utf8'), filePath);
    reference = { body: parsed.body, baseDir: path.dirname(filePath) };
  } catch (error) {
    debugLogger.warn(`cannot read the ${skillName} reference: ${error}`);
  }
  cache.set(skillName, reference);
  return reference;
}

/**
 * How a reference reaches the model in this session.
 *
 * - `skill` — the Skill tool is in the request; the model can load it.
 * - `skill-via-tool-search` — the Skill tool is registered but its schema can
 *   be withheld by a `tools.eager` allowlist; the model reaches it through the
 *   tool_search + tool_call bridge. Whether it is declared right now is not
 *   asked: this is recorded for the session, and a resumed-history
 *   re-declaration lasts only until `/clear`.
 * - `inline` — no route to any skill; the reference has to travel in the
 *   tool's own description.
 * - `withheld` — the user turned this reference off; carry nothing.
 *
 * 日本語
 * このセッションでリファレンスがモデルに届く経路。
 *
 * - `skill` — Skill ツールがリクエストに含まれており、モデルがロードできる。
 * - `skill-via-tool-search` — Skill ツールは登録済みだが、`tools.eager` 許可リストにより
 *   スキーマが隠され得る。モデルは tool_search + tool_call ブリッジ経由で到達する。
 *   今まさに宣言されているかどうかは問わない: これはセッション単位で記録される値であり、
 *   再開した履歴による再宣言も `/clear` までしか続かないからである。
 * - `inline` — どのスキルにも到達できない。リファレンスはツール自身の説明文に載せて運ぶ必要がある。
 * - `withheld` — ユーザーがこのリファレンスをオフにした。何も載せない。
 *
 * 【補足】TypeScript の文字列リテラルのユニオン型。Java の enum に近いが、実行時の値は単なる文字列。
 */
export type BundledReferenceRoute =
  | 'skill'
  | 'skill-via-tool-search'
  | 'inline'
  | 'withheld';

/**
 * Decide the route for this config.
 *
 * Order matters: a user opt-out wins over the lack of a Skill tool, because
 * the opt-out says "not this text" regardless of how it would have arrived.
 *
 * Tool presence is read through `getAllToolNames()`, which counts lazy
 * factories: this runs while the tool that needs it is being constructed, and
 * the Skill tool may not be instantiated yet. A question this cannot answer
 * resolves to `skill` — pointing at a skill that turns out to be missing costs
 * the model one failed call, while inlining the reference into every request
 * costs every turn of the session.
 *
 * 日本語
 * この設定（config）に対する経路を決める。
 *
 * 判定順序が重要: ユーザーのオプトアウトは「Skill ツールがない」ことより優先する。
 * オプトアウトは届け方に関係なく「このテキストは要らない」という意思だからである。
 *
 * ツールの有無は `getAllToolNames()` で調べる。これは遅延ファクトリ（lazy factory）も数に含める:
 * この関数は、それを必要とするツールの構築中に走るため、Skill ツールはまだインスタンス化
 * されていないかもしれない。判定できない問いは `skill` に倒す — 存在しないスキルを案内しても
 * モデルの失敗呼び出しが 1 回増えるだけだが、リファレンスを毎リクエストにインライン展開すると
 * セッションの全ターンでコストがかかるからである。
 *
 * 【補足】判定手順:
 * 1. bundled レベル全体が無効 → 'withheld'
 * 2. このスキルが名前指定で無効 → 'withheld'
 * 3. SkillManager がない（スキル機能自体がオフ）→ 'inline'
 * 4. ツール名一覧が取れない → 'skill'（安全側ではなく低コスト側に倒す）
 * 5. Skill ツールが登録されていない（deny 等）→ 'inline'
 * 6. Skill ツールが遅延（deferred）かつ非表示 → tool_search と tool_call が両方あれば
 *    'skill-via-tool-search'、なければ 'inline'
 * 7. それ以外 → 'skill'
 * `config.getXxx?.()` のオプショナルチェーンは、テスト用の部分的な Config モックでも落ちないようにするため【推測】。
 */
export function resolveBundledReferenceRoute(
  config: Config,
  skillName: string,
): BundledReferenceRoute {
  try {
    if (config.getDisabledSkillLevels?.()?.has('bundled')) return 'withheld';
    if (
      config.isSkillEnabled?.({
        name: skillName,
        level: 'bundled',
      }) === false
    ) {
      return 'withheld';
    }
    if (!config.getSkillManager?.()) return 'inline';
    const registry = config.getToolRegistry?.();
    const toolNames = registry?.getAllToolNames?.();
    if (!Array.isArray(toolNames)) return 'skill';
    if (!toolNames.includes(ToolNames.SKILL)) return 'inline';
    if (isToolDeferredBehindToolSearch(config, ToolNames.SKILL)) {
      // A withheld schema is only reachable through the tool_search +
      // tool_call bridge. Without BOTH halves the Skill tool is registered
      // but invisible, which is no route at all — with tool_search alone the
      // schema can be reviewed but never invoked. Whether it is declared
      // right now is not asked: this is recorded for the session, and a
      // resumed-history re-declaration lasts only until `/clear`.
      //
      // 日本語
      // 隠されたスキーマに到達できるのは tool_search + tool_call ブリッジ経由だけである。
      // 両方そろっていないと、Skill ツールは登録されていても見えず、経路がないのと同じ —
      // tool_search だけではスキーマを確認できても呼び出せない。今まさに宣言されているかは
      // 問わない: これはセッション単位で記録され、再開履歴による再宣言も `/clear` までしか続かない。
      return toolNames.includes(ToolNames.TOOL_SEARCH) &&
        toolNames.includes(ToolNames.TOOL_CALL)
        ? 'skill-via-tool-search'
        : 'inline';
    }
    return 'skill';
  } catch (error) {
    debugLogger.warn(`cannot resolve the ${skillName} route: ${error}`);
    return 'skill';
  }
}

/**
 * What a tool's description holds about the reference, derived from the route
 * plus whether the file can actually be read.
 *
 * - `pointer` — names the skill.
 * - `pointer-via-tool-search` — names the skill and says to reach it through
 *   the tool_search + tool_call bridge.
 * - `inline` — carries the reference in full.
 * - `withheld` — says nothing about it.
 *
 * 日本語
 * ツールの説明文がリファレンスについて何を持つか。経路（route）と、ファイルが実際に
 * 読めるかどうかから導かれる。
 *
 * - `pointer` — スキル名を案内する。
 * - `pointer-via-tool-search` — スキル名を案内し、tool_search + tool_call ブリッジ経由で
 *   到達するよう伝える。
 * - `inline` — リファレンス全文を載せる。
 * - `withheld` — 何も触れない。
 */
export type BundledReferenceSurface =
  | 'pointer'
  | 'pointer-via-tool-search'
  | 'inline'
  | 'withheld';

// 【補足】route を surface に変換する。違いは 'inline' のときだけで、SKILL.md が読めなければ
// 'pointer' に格下げする。agent-delegation-skill.ts の resolveAgentDelegationSurface() と
// workflow-authoring-skill.ts から呼ばれる。
export function resolveBundledReferenceSurface(
  config: Config,
  skillName: string,
): BundledReferenceSurface {
  const route = resolveBundledReferenceRoute(config, skillName);
  switch (route) {
    case 'skill':
      return 'pointer';
    case 'skill-via-tool-search':
      return 'pointer-via-tool-search';
    case 'withheld':
      return 'withheld';
    case 'inline':
      // Inlining needs the file. Without it the pointer is the only text left
      // that names the reference at all.
      // 日本語
      // インライン展開にはファイルが必要。ファイルがなければ、リファレンスに言及できる
      // 唯一のテキストはポインターしか残らない。
      return readBundledReference(skillName) ? 'inline' : 'pointer';
    default: {
      // Unreachable while every route has a case above. Typed `never` so a
      // new route is a compile error here rather than a silent pointer.
      // 日本語
      // 上で全経路に case がある限り到達しない。`never` 型にしておくことで、経路が増えたときに
      // 黙ってポインター扱いになるのではなくコンパイルエラーになる。
      const unhandled: never = route;
      return unhandled;
    }
  }
}

/**
 * Whether a registered tool's schema can be withheld from the request:
 * permission-deferred by a `tools.eager` allowlist and not listed in
 * `tools.visible`. A ToolSearch reveal is not consulted, because `/clear`
 * drops it — a decision recorded once has to ask this. CodeModeOnly invokes
 * deferred tools through `exec` instead of the Direct-mode bridge.
 *
 * 日本語
 * 登録済みツールのスキーマがリクエストから隠され得るかどうか: `tools.eager` 許可リストにより
 * 権限的に遅延（permission-deferred）されており、かつ `tools.visible` に載っていない場合。
 * ToolSearch による公開（reveal）は参照しない。`/clear` で消えるためで、一度だけ記録する判定は
 * こちらを問う必要がある。CodeModeOnly では遅延ツールを Direct モードのブリッジではなく
 * `exec` 経由で呼び出すので、常に false を返す。
 */
function isToolDeferredBehindToolSearch(config: Config, name: string): boolean {
  if (config.getToolMode?.() === ToolMode.CodeModeOnly) return false;
  if (!config.getToolRegistry?.()?.isPermissionDeferred?.(name)) return false;
  return !config.getVisibleTools?.()?.has(name);
}

/**
 * Whether a registered tool's schema is withheld from the Direct-mode request
 * right now. Used each turn by the Workflow keyword and mode reminders.
 *
 * The registry covers native deferral, but a permission-deferred lazy factory
 * has no instance yet and still needs the construction-time fallback.
 *
 * 日本語
 * 登録済みツールのスキーマが、今この時点で Direct モードのリクエストから隠されているかどうか。
 * Workflow のキーワード・モードのリマインダー（packages/core/src/core/workflow-intent.ts）から毎ターン使われる。
 *
 * ネイティブな遅延はレジストリが扱うが、権限的に遅延された遅延ファクトリにはまだインスタンスが
 * ないため、構築時用のフォールバック判定（isToolDeferredBehindToolSearch）も必要になる。
 *
 * 【補足】上の isToolDeferredBehindToolSearch との違い: こちらは「今」の状態を問うので、
 * ToolSearch で既に公開済み（isDeferredToolRevealed）なら隠れていないと判定する。
 */
export function isToolHiddenBehindToolSearch(
  config: Config,
  name: string,
): boolean {
  if (config.getToolMode?.() === ToolMode.CodeModeOnly) return false;
  const registry = config.getToolRegistry?.();
  if (registry?.isDeferredAndHidden?.(name)) return true;
  if (!isToolDeferredBehindToolSearch(config, name)) return false;
  return !registry?.isDeferredToolRevealed?.(name);
}

/**
 * The one wording for reaching a hidden deferred tool through the
 * tool_search + tool_call bridge, shared by every tool description, failure
 * hint and reminder that needs it so they never phrase it differently.
 * tool_search only REVIEWS the schema — invoking still goes through tool_call,
 * so the sentence must name both halves or it sends the model down a dead end.
 *
 * Conditional on purpose: a description is built once, and a tool can be
 * re-declared later in the session (a resumed history that references it) and
 * dropped again by `/clear`, so neither a flat "it is deferred" nor leaving
 * the sentence out stays true for the whole session.
 *
 * 日本語
 * 隠れた遅延ツールに tool_search + tool_call ブリッジ経由で到達する方法を伝える唯一の文言。
 * これを必要とするツール説明文・失敗時ヒント・リマインダーすべてで共有し、言い回しがずれないようにする。
 * tool_search はスキーマを「確認」するだけで、呼び出しは tool_call を通る。だから文には両方を
 * 書かないと、モデルを行き止まりに誘導してしまう。
 *
 * 意図的に条件文（「ツール一覧になければ…」）にしている: 説明文は一度だけ組み立てられるが、
 * ツールはセッションの途中で再宣言され（そのツールを参照する再開履歴など）、`/clear` で再び
 * 外されることがある。そのため「遅延されている」と断言しても、文を省いても、セッション全体を通して
 * 正しい状態にはならない。
 */
export function toolSearchBridgeSentence(toolDisplayName: string): string {
  return `If the ${toolDisplayName} tool is not in your tool list, review its schema with \`tool_search\` and then invoke it with \`tool_call\`.`;
}
