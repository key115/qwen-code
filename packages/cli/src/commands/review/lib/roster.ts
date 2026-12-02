/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Which agents this review is required to launch, derived from the plan.
//
// "Which agents must exist" was, until now, a sentence in a document. The skill
// says Agent 0 runs on every PR review; dogfooded against a real PR, **it was
// never launched**, and nothing in the run could tell — the coverage check asks
// what the agents that *did* run were given, and an agent that does not run leaves
// no transcript to ask. An omission is invisible precisely because it is an
// omission. The only cure is a list of who should have been there, written by
// something other than the thing doing the launching.
//
// The plan is that something. It already knows everything the roster turns on:
// the topology (from `srcDiffLines` / `diffLines`), whether the diff deletes
// anything (so whether the removed-behaviour audit has a job), which files were
// rewritten heavily enough to need whole-file invariant agents, and — from the
// fields the capturing command wrote — whether there is a pull request to check an
// issue against and a local tree to build and grep.
//
// Nothing here is supplied by the caller. A roster the caller could shrink is a
// roster that gets shrunk.
//
// 日本語
// 計画（plan）から導き出す、このレビューで必ず起動すべきエージェントの一覧。
//
// 「どのエージェントが存在しなければならないか」は、これまで文書中の一文にすぎなかった。
// スキルには「Agent 0 はすべての PR レビューで実行する」と書かれていたが、実際の PR で試したところ **一度も起動されておらず**、
// 実行中のどこもそれに気付けなかった。確認範囲のチェックは「実際に動いたエージェントに何を渡したか」を問うもので、
// 動かなかったエージェントは問うべき記録（トランスクリプト）を残さない。欠落は欠落であるがゆえに見えない。
// 唯一の対策は、起動する側とは別のものが書いた「本来いるべき担当者の一覧」である。
//
// その「別のもの」が計画である。担当者一覧（roster）が依存する情報はすべて計画が既に持っている:
// 構成（topology。srcDiffLines / diffLines から決まる）、差分に削除があるか（削除された振る舞いの監査に仕事があるか）、
// ファイル全体の不変条件を見る担当者が必要なほど大きく書き換えられたファイル、
// そして取得コマンドが書いたフィールドから分かる「issue と照合すべき PR があるか」「ビルドや grep ができるローカルツリーがあるか」。
//
// ここで呼び出し側から与えられるものは何もない。呼び出し側が縮められる一覧は、いずれ縮められてしまう。
//
// 【補足】このファイルの役割: `qwen review` のマルチエージェントレビューで「起動が必須の担当エージェント」を計画 JSON から決定する。
// 主要な呼び出し元: lib/coverage.ts（check-coverage.ts が使う、全担当が実行されたかの検査）、agent-prompt.ts（--roster で担当一覧を出力）、
// compose-review.ts（投稿前の再計算・ゲート）。役割 ID（'0', '1a'〜'1e', '2'〜'7', 'chunk', 'invariant-*' など）の
// 意味と指示文は agent-briefs.ts にある。構成の判定（isTerritoryFanOut）は budget.ts。
// 設計の基本方針は「不明なときは担当を減らさず増やす（fail-safe）」で、各判定関数の多くがこの非対称性に従う。

import type { RepositoryContextRoleId, RoleId } from './agent-briefs.js';
import { DOCS_NAV_PROFILE } from './docs-nav-profile.js';
import { repositoryContextOf } from './repository-context.js';
import { pathTool } from '../script-lint.js';
// The topology gate lives in `budget.ts` — it is a size ruling, and the round
// cap needs the same one. Re-exported here because this file was its home and
// the roster is where a reader looks for "which fan-out was owed".
// 構成（topology）の判定は budget.ts にある。これはサイズに関する判定で、ラウンド上限も同じ判定を必要とするため。
// このファイルが元の置き場所であり、「どの規模の分担が必要だったか」を読者が探すのは担当一覧なので、ここから再エクスポートする。
// 【補足】`export { ... } from` は ESM の再エクスポート構文。直後の import はこのファイル内で自分でも使うためのもの。
export { isTerritoryFanOut, isFixAuditRound } from './budget.js';
import { isTerritoryFanOut } from './budget.js';

/**
 * How this review's diff was captured — which decides what can be asked of it.
 *
 * Inferred from the fields the capturing command wrote, rather than taken as an
 * argument: `fetch-pr` alone creates a worktree, `capture-local` alone reports the
 * untracked files it swept in, and `plan-diff` — the cross-repo lightweight path —
 * writes neither, because it has neither a pull request it can reach locally nor a
 * tree to look at.
 *
 * 日本語
 * このレビューの差分をどう取得したか。これにより、差分に対して何を求められるかが決まる。
 *
 * 引数として受け取らず、取得コマンドが書いたフィールドから推測する:
 * ワークツリーを作るのは fetch-pr だけ、取り込んだ未追跡ファイルを報告するのは capture-local だけ。
 * plan-diff（別リポジトリの軽量経路）はどちらも書かない。手元から参照できる PR も、調べるツリーもないからである。
 *
 * 【補足】TypeScript の文字列リテラルのユニオン型。Java の enum に近いが、実体はただの文字列で、
 * 'pr-worktree' | 'local' | 'diff-only' 以外の文字列を代入するとコンパイルエラーになる。
 */
export type ReviewMode =
  /** Same-repo PR: a worktree, a PR number, a local tree to build and grep. （同一リポジトリの PR: ワークツリー、PR 番号、ビルドや grep ができるローカルツリーがある。） */
  | 'pr-worktree'
  /** Uncommitted local changes or a single file: a tree, but no PR. （未コミットのローカル変更または単一ファイル: ツリーはあるが PR はない。） */
  | 'local'
  /** Cross-repo lightweight: the diff and nothing else. （別リポジトリの軽量経路: 差分以外に何もない。） */
  | 'diff-only';

// 【補足】フィールドがすべて unknown 型なのは、計画 JSON をディスクから読んだ未検証の値として扱うため。
// 各判定関数は typeof / Array.isArray などで実際の型を確かめてから使う（Java で Object を受けて instanceof で確かめるのに近い）。
/** The plan, as far as the roster needs it. （担当一覧の判定に必要な範囲での計画。） */
export interface RosterPlan {
  reviewProfile?: unknown;
  ownerRepo?: unknown;
  chunks?: Array<{ id?: unknown }>;
  files?: Array<{
    path?: unknown;
    kind?: unknown;
    heavy?: unknown;
    addedLines?: unknown;
    removedLines?: unknown;
    /** Lines in the post-change file; 0 for a true deletion (see report.ts). （変更後のファイルの行数。本当に削除されたファイルでは 0（report.ts 参照）。） */
    fileLines?: unknown;
  }>;
  srcDiffLines?: unknown;
  diffLines?: unknown;
  worktreePath?: unknown;
  prNumber?: unknown;
  untrackedFiles?: unknown;
  /**
   * The wrapper-vocabulary signal the capturing command computed from the diff
   * (diff-plan.ts). Gates Agent 1e; the gate fails safe (see `hasWrapperTypes`).
   *
   * 日本語
   * 取得コマンドが差分から計算したラッパー型の語彙の兆候（diff-plan.ts）。
   * Agent 1e を起動するかの判定に使い、判定は安全側に倒す（hasWrapperTypes を参照）。
   */
  wrapperSignal?: unknown;
  /**
   * The review's effort, as the capturing command recorded it (`--effort`).
   * `'medium'` is the balanced tier and drops the adversarial personas
   * (6a/6b/6c), the counter-frame audit (6d) and the language-pitfall and
   * wrapper/proxy specialists (1d/1e);
   * anything else — including absent — keeps the full roster. It lives in the plan, not in
   * a caller argument, on purpose: the roster this file computes must not be
   * shrinkable by whoever calls `requiredAgents`, or the shrink is what gets
   * called. `check-coverage`, `agent-prompt --roster` and `compose-review`'s
   * recomputation then all read the same value and cannot disagree.
   *
   * 日本語
   * 取得コマンドが記録したレビューの effort（--effort）。
   * 'medium' はバランス重視の段階で、敵対的ペルソナ（6a/6b/6c）、逆フレーム監査（6d）、
   * 言語の落とし穴とラッパー/プロキシの専門担当（1d/1e）を外す。それ以外（未指定を含む）は全担当を維持する。
   * 呼び出し側の引数ではなく計画に置くのは意図的である: requiredAgents を呼ぶ側が担当一覧を縮められてはならず、
   * 縮められるなら縮められた版が呼ばれることになる。check-coverage、agent-prompt --roster、compose-review の再計算が
   * すべて同じ値を読むので、結果が食い違うこともない。
   */
  effort?: unknown;
  repositoryContext?: unknown;
  /**
   * The capture command's incremental ruling. The roster reads it through
   * `isTerritoryFanOut` — a critical-posture round keeps the territory
   * shape and the full agent set whatever the narrowed delta's size says.
   *
   * 日本語
   * 取得コマンドによる増分レビューの判定。担当一覧は isTerritoryFanOut を通して読む。
   * critical 姿勢のラウンドは、絞り込んだ差分の大きさにかかわらず、テリトリー分担の形と全担当を維持する。
   */
  incremental?: unknown;
}

/** One agent this review must launch. （このレビューで起動しなければならない担当 1 件。） */
export interface RequiredAgent {
  /** The key `agent-prompt` records its prompt under, and coverage looks up. （agent-prompt がプロンプトを記録し、確認範囲の検査が参照するキー。） */
  key: string;
  /** A dimension role, or a Step 3B territory. （観点ごとの役割、またはステップ 3B のテリトリー担当（chunk）。） */
  role: RoleId | 'chunk';
  // 【補足】`RoleId | 'chunk'` はユニオン型。agent-briefs.ts の役割 ID に加え、文字列 'chunk' も取り得る。
  /** The territory a chunk agent owns. （チャンク担当が受け持つテリトリーの番号。） */
  chunk?: number;
  /** The heavy file an invariant agent owns. （不変条件担当が受け持つ heavy なファイル。） */
  file?: string;
}

// 【補足】取得モードの判定: worktreePath があれば PR ワークツリー、untrackedFiles 配列があればローカル、どちらもなければ差分のみ。
export function reviewMode(plan: RosterPlan): ReviewMode {
  if (typeof plan.worktreePath === 'string' && plan.worktreePath) {
    return 'pr-worktree';
  }
  if (Array.isArray(plan.untrackedFiles)) return 'local';
  return 'diff-only';
}

/** Does the diff remove or replace anything? If not, 1b has nothing to audit. （差分は何かを削除・置換しているか。していなければ 1b に監査対象はない。） */
function hasDeletions(plan: RosterPlan): boolean {
  const files = Array.isArray(plan.files) ? plan.files : [];
  // No `files[]` at all is not "no deletions" — it is "we do not know", and the
  // safe answer to that is to run the audit. An agent with nothing to find costs
  // one return; a removed guard nobody looked for costs whatever it was guarding.
  // files[] がまったくないのは「削除なし」ではなく「分からない」であり、その場合の安全な答えは監査を実行すること。
  // 見つけるものがない担当のコストは 1 回の応答だけだが、誰も探さなかった削除済みの安全確認のコストは、それが守っていたもの全部になる。
  if (files.length === 0) return true;
  return files.some((f) => Number(f?.removedLines ?? 0) > 0);
}

/**
 * Does the diff signal a wrapping type — the gate for Agent 1e.
 *
 * Only an EXPLICIT `wrapperSignal: false` answers no. The signal is a cheap
 * vocabulary heuristic computed at capture time (diff-plan.ts) with imperfect
 * recall, and since this change also removes the wrapper-routing clause from
 * Agent 1a, a miss here would leave the class owned by nobody — so everything
 * but the one value a current capture command writes is "run the check": an
 * absent field (a plan an older CLI wrote — the version skew this skill has
 * already measured once), `true`, or junk. Same asymmetry as `hasDeletions`:
 * an agent with nothing to find costs one return; a wrapper that re-enters
 * itself costs whatever it wraps.
 *
 * 日本語
 * 差分がラッパー型の兆候を示すか（Agent 1e の起動条件）。
 *
 * 「いいえ」と答えるのは明示的な `wrapperSignal: false` だけ。この兆候は取得時に計算する安価な語彙ヒューリスティック
 * （diff-plan.ts）で再現率は完全でない。しかもこの変更で Agent 1a からラッパー経路の確認条項を取り除いたため、
 * ここで見逃すとその種類の不具合は誰の担当でもなくなる。そこで現行の取得コマンドが書く 1 つの値以外はすべて「確認を実行」とする:
 * フィールドなし（古い CLI が書いた計画。このスキルで一度実測したバージョン差）、true、不正な値。
 * hasDeletions と同じ非対称性で、見つけるもののない担当のコストは 1 回の応答、自分自身に再入するラッパーのコストはそれが包むもの全部。
 */
function hasWrapperTypes(plan: RosterPlan): boolean {
  return plan.wrapperSignal !== false;
}

/** A PR number the plan actually resolved: a positive integer, as a number or the
 *  string `fetch-pr` writes. `null`, `0`, `''` and non-numeric junk are 'no PR'. */
// 計画が実際に解決した PR 番号か: 正の整数で、数値または fetch-pr が書く文字列。
// null、0、''、数字でない値はすべて「PR なし」。
export function isPositivePrNumber(value: unknown): boolean {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0;
  if (typeof value === 'string')
    return /^\d+$/.test(value) && Number(value) > 0;
  return false;
}

/**
 * Does the diff touch a file a linter owns by path — a shell script, a workflow,
 * a Dockerfile? Detected by path alone (`pathTool`), the same detector the command
 * uses, because here only the plan's file paths are in hand, not the files. A
 * shebang-only extensionless script does not trip this — the roster cannot read it.
 *
 * `compose-review`'s deterministic script-lint gate reads this to decide whether a
 * script-lint report was OWED — a diff that carries such a file but produced no
 * report fails closed to unreviewed. It is the one predicate both the orchestrator's
 * `qwen review script-lint` step and the gate that checks its output share, so they
 * cannot disagree about what counts as an executable script.
 *
 * 日本語
 * 差分が、パスによってリンターの担当が決まるファイル（シェルスクリプト、ワークフロー、Dockerfile）に触れているか。
 * パスだけで判定する（pathTool）。コマンドと同じ判定器を使うのは、ここで手元にあるのが計画のファイルパスだけで、ファイル本体はないため。
 * 拡張子がなくシバン（#!）だけで分かるスクリプトはここでは検出されない（担当一覧は中身を読めない）。
 *
 * compose-review の決定的な script-lint ゲートは、これを読んで script-lint のレポートが「必要だったか」を判断する。
 * 該当ファイルを含むのにレポートがない差分は、安全側に倒して未レビュー扱いになる。
 * 取りまとめ役の `qwen review script-lint` ステップと、その出力を検査するゲートが共有する唯一の判定なので、
 * 何を実行可能スクリプトとみなすかで両者が食い違うことはない。
 */
export function hasExecutableScript(plan: RosterPlan): boolean {
  const files = Array.isArray(plan.files) ? plan.files : [];
  // `fileLines` distinguishes a TRUE deletion (0, no post-image, exempt) from a
  // surviving file (>0, still owed) ONLY in pr-worktree, where the report resolves
  // real post-image line counts. In local/diff-only NO post-image is available and
  // the report builder writes `fileLines: 0` for EVERY file — there 0 means
  // "unknown", not "deleted", so keying on it would read a surviving `deploy.sh` as
  // deleted and let a missing script-lint report pass uncapped. Trust it only where
  // it is real; elsewhere fail safe and owe any path-detected script.
  // fileLines が「本当の削除」（0、変更後のファイルなし、対象外）と「残っているファイル」（>0、まだ必要）を区別できるのは
  // pr-worktree モードだけで、そこではレポートが実際の変更後の行数を解決する。local/diff-only では変更後のファイルがなく、
  // レポート生成側はすべてのファイルに fileLines: 0 を書く。そこでの 0 は「削除」ではなく「不明」なので、
  // これを根拠にすると残っている deploy.sh を削除済みと読み、script-lint レポートの欠落を見逃してしまう。
  // 実値がある場合だけ信頼し、それ以外は安全側に倒してパスで検出したスクリプトをすべて要求する。
  const trustsFileLines = reviewMode(plan) === 'pr-worktree';
  return files.some((f) => {
    if (typeof f?.path !== 'string' || pathTool(f.path) === null) return false;
    if (!trustsFileLines) return true;
    return Number(f.fileLines ?? 1) > 0;
  });
}

/**
 * Does the diff touch a file whose CONTENT a future agent follows as
 * instructions — a skill, an agent brief, a prompt template? Path-detected,
 * like `hasExecutableScript`: names this ecosystem reserves for instruction
 * prose, because only the plan's file paths are in hand here. The predicate is
 * deliberately generous — `prompt-record.ts` (code about prompts) trips it too
 * — because the false-positive cost is one agent returning a documented empty
 * scope, while a prompt file nobody executed is how #9655's guidance shipped
 * a misattribution four review rounds read as sound. A repository whose
 * prompt files match none of these shapes requires `prose-exec` back through
 * a manifest rule instead.
 *
 * 日本語
 * 差分が、将来のエージェントが「指示として従う」内容のファイル（スキル、エージェントへの指示書、プロンプトテンプレート）に触れているか。
 * hasExecutableScript と同様にパスで判定する。ここで手元にあるのは計画のファイルパスだけなので、
 * このエコシステムが指示文用に予約している名前で判定する。判定は意図的に広めで、prompt-record.ts（プロンプトに関するコード）も該当する。
 * 誤検出のコストは担当 1 人が「対象なし」と記録して返るだけだが、誰も実行しなかったプロンプトファイルこそ、
 * #9655 の指示が誤った帰属を含んだまま出荷され、4 回のレビューで正しいと読まれた原因だった。
 * どの形にも当てはまらないプロンプトファイルを持つリポジトリは、マニフェストの規則で prose-exec を要求し直す。
 */
export function isPromptPath(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  if (base === 'SKILL.md') return true;
  // Root guidance files agents follow as standing instructions, by each
  // ecosystem's reserved name — they carry operational recipes, and an
  // AGENTS.md-only diff whose new instructions get readings but no execution
  // is the motivating incident's shape verbatim.
  // エージェントが常設の指示として従う、ルート直下のガイダンスファイル（各エコシステムの予約名）。
  // 運用手順を含んでおり、AGENTS.md だけの差分で新しい指示が読まれるだけで実行されないのは、きっかけとなった事例そのものの形である。
  if (/^(AGENTS|CLAUDE|QWEN|GEMINI)\.md$/.test(base)) return true;
  if (base === 'copilot-instructions.md') return true;
  // Agent and slash-command definitions, and prompts/ directories.
  // エージェント定義とスラッシュコマンド定義、および prompts/ ディレクトリ。
  if (/(^|\/)\.(claude|qwen)\/(agents|commands)\//.test(path)) return true;
  if (/(^|\/)prompts\//.test(path)) return true;
  // The pipeline's own review rules: load-rules reads them FIRST and bakes
  // them into every brief — instruction prose it provably follows, matching
  // none of the reserved shapes above.
  // パイプライン自身のレビュー規則: load-rules が最初に読み、すべての指示書に組み込む。
  // 確実に従われる指示文でありながら、上の予約形のどれにも当てはまらない。
  if (/(^|\/)\.qwen\/review-rules\.md$/.test(path)) return true;
  // Test code ABOUT prompts pins them; it is not itself followed as one.
  // Guard the token fallback only: a file in a reserved directory is
  // followed as instructions under ANY name (FileCommandLoader globs
  // **/*.md with no test filter), so a `.test.` basename must not hide it.
  // プロンプト「についての」テストコードはそれを固定するもので、それ自体が指示として従われるわけではない。
  // ただしこの除外はトークンによる判定（最後のフォールバック）にだけ効かせる: 予約ディレクトリ内のファイルは名前に関係なく
  // 指示として従われる（FileCommandLoader はテストを除外せず **/*.md を拾う）ので、basename の `.test.` で隠してはならない。
  if (/\.(test|spec)\./.test(base)) return false;
  // Skill bundles, by the loader's own marker — the `skills/` segment above
  // a SKILL.md — rather than by one more filename: everything prose in a
  // bundle is read AND followed (SKILL.md says so of `references/posting.md`
  // and `references/persistence.md` verbatim), and a hand-listed set has no
  // last corner (this file grew `.qwen/review-rules.md` for exactly that
  // reason). After the test guard on purpose: a bundle's unit tests pin its
  // prose, they are not followed as it, and the reserved-directory override
  // above is licensed only by FileCommandLoader's untested glob.
  // スキルバンドルは、ファイル名を一つずつ足すのではなく、ローダー自身の目印（SKILL.md の上にある skills/ セグメント）で判定する。
  // バンドル内の文章はすべて読まれ、かつ従われる（SKILL.md は references/posting.md と references/persistence.md について明言している）。
  // 手で列挙した集合には必ず抜けが残る（このファイルが .qwen/review-rules.md を足したのもまさにその理由）。
  // テスト除外の後に置くのは意図的: バンドルの単体テストは文章を固定するもので従われるものではなく、
  // 上の予約ディレクトリの例外は FileCommandLoader のテスト除外のない glob によってのみ正当化される。
  if (/(^|\/)skills\//.test(path)) return /\.(md|ya?ml|txt)$/i.test(base);
  // 【補足】最後のフォールバック: 拡張子を除いたファイル名を - _ . で分割し、prompt(s) / brief(s) というトークンを含めば該当とする。
  // 例: `agent-briefs.ts` → ['agent','briefs'] → 該当。
  const stem = base.replace(/\.[^.]+$/, '');
  return stem
    .split(/[-_.]/)
    .some((token) => /^(prompts?|briefs?)$/.test(token));
}

/**
 * Any changed file `isPromptPath` recognises — the prose-execution trigger.
 *
 * No `files[]` at all is not "no prompt files" — it is "we do not know" (a
 * plan an older CLI wrote — the version skew this file already fails safe on
 * twice), and the safe answer is the one `hasDeletions` gives: run the audit.
 * An agent with nothing to execute costs one documented empty-scope return; a
 * changed instruction file nobody executed is the motivating incident.
 *
 * 日本語
 * isPromptPath が認識する変更ファイルがあるか（prose-exec 担当の起動条件）。
 *
 * files[] がまったくないのは「プロンプトファイルなし」ではなく「分からない」（古い CLI が書いた計画。
 * このファイルが既に 2 度安全側に倒しているバージョン差）であり、安全な答えは hasDeletions と同じく「監査を実行する」。
 * 実行するものがない担当のコストは「対象なし」と記録して返る 1 回だけ。誰も実行しなかった変更済み指示ファイルが、きっかけとなった事例である。
 */
export function hasPromptFiles(plan: RosterPlan): boolean {
  const files = Array.isArray(plan.files) ? plan.files : [];
  if (files.length === 0) return true;
  return files.some((f) => typeof f?.path === 'string' && isPromptPath(f.path));
}

/**
 * Is the counter-frame audit (6d) owed? Its two mandatory extractions — the
 * author's nominated frame and the motivating incident — both live in the PR
 * description, so a review with no PR identity has no frame to counter and no
 * incident to replay: requiring 6d there manufactures a fourth undirected
 * persona, the exact degradation the role exists to counter. Same identity
 * condition as Agent 0 (the brief builder welds the context pointer from the
 * same two fields), the personas' effort tier (medium skips it), and — unlike
 * the personas — both topologies: the frame spans territories.
 *
 * 日本語
 * 逆フレーム監査（6d）が必要か。必須の 2 つの抽出（作者が示した論点の枠組みと、きっかけとなった事例）はどちらも PR の説明にあるので、
 * PR の識別情報がないレビューには反論すべき枠組みも再現すべき事例もない。そこで 6d を要求すると方向性のない 4 人目のペルソナを
 * 作り出すだけで、この役割が防ぐはずの劣化そのものになる。条件は Agent 0 と同じ識別情報（指示書の生成側は同じ 2 フィールドから
 * コンテキストへの参照を組み立てる）、ペルソナと同じ effort 段階（medium では省く）、そしてペルソナと違い両方の構成で動く
 * （枠組みはテリトリーをまたぐため）。
 */
function countersFrame(plan: RosterPlan): boolean {
  return (
    plan.effort !== 'medium' &&
    isPositivePrNumber(plan.prNumber) &&
    typeof plan.ownerRepo === 'string'
  );
}

/** Source files rewritten heavily enough that the diff is the wrong frame. （差分という枠組みが適さないほど大きく書き換えられたソースファイル。） */
function heavyFiles(plan: RosterPlan): string[] {
  const files = Array.isArray(plan.files) ? plan.files : [];
  return files
    .filter((f) => f?.heavy === true && typeof f.path === 'string')
    .map((f) => f.path as string);
}

/**
 * Every agent this plan requires, and the key each one's prompt is recorded under.
 *
 * Maxima are not requirements: Agent 8 is optional by construction ("launch none
 * when no domain stands out — the common case"), so it is not here. Nothing in this
 * list is discretionary. If a role is in it, a review that did not launch it has a
 * dimension nobody reviewed, and must not certify the diff.
 *
 * 日本語
 * この計画が要求するすべての担当と、それぞれのプロンプトを記録するキー。
 *
 * 上限は要件ではない: Agent 8 は構造上任意（「目立つ領域がなければ起動しない。それが普通」）なのでここには含めない。
 * この一覧に裁量の余地はない。役割が含まれていれば、それを起動しなかったレビューには誰も見ていない観点があり、差分を承認してはならない。
 *
 * 【補足】決定手順の概要:
 * 1. docs-nav プロファイルなら docs-nav 担当だけを返す。
 * 2. PR 番号と ownerRepo があれば Agent 0（issue との整合性）を追加。
 * 3. 大規模差分（isTerritoryFanOut: ステップ 3B）ならチャンクごとの担当 + test-matrix（countersFrame が真なら +6d）。
 *    小規模（ステップ 3A）なら観点ごとの担当 1a, 2, 3a-3c, 4, 5（effort が medium 以外なら 6a-6c, 1d も。6d は countersFrame、1e は hasWrapperTypes が真のとき）。
 * 4. 削除があれば 1b、ツリーがあれば prose-exec（指示ファイル変更時）・1c・7。
 * 5. 3B では heavy なファイルごとに invariant-a/b/c。
 * 6. リポジトリコンテキストが要求する役割を、方針と矛盾しない範囲で追加。
 */
export function requiredAgents(plan: RosterPlan): RequiredAgent[] {
  if (plan.reviewProfile === DOCS_NAV_PROFILE) {
    return [{ key: 'docs-nav', role: 'docs-nav' }];
  }
  const mode = reviewMode(plan);
  const out: RequiredAgent[] = [];
  const add = (role: RoleId, file?: string) =>
    out.push({ key: file ? `${role}--${file}` : role, role, file });
  // 【補足】add はクロージャ（外側の out に追加する内部関数）。file 付きならキーを `役割--パス` にして、ファイルごとに別担当として区別する。

  // Issue fidelity needs a pull request to fetch, and the PR number is only in the
  // plan when the review resolved one locally. A cross-repo lightweight review does
  // run Agent 0 — it is pure GitHub API — but its plan does not carry the number,
  // so this cannot require it, and says so rather than pretending.
  // A positive PR number, not merely `!== undefined`: a plan carrying
  // `prNumber: null`, `0` or `''` is 'no PR resolved', and requiring Agent 0 for
  // it would block a review over an issue agent that had nothing to fetch.
  // `fetch-pr` writes the number as a STRING (`"6766"`), so accept a numeric
  // string as well as a number — checking `typeof === 'number'` alone would drop
  // Agent 0 from every real PR review.
  // Any mode, not just pr-worktree: a lightweight cross-repo plan now carries
  // the PR identity too (plan-diff --pr/--repo, passed only when pr-context
  // succeeded), and a review that fetched the PR's context owes the
  // issue-fidelity pass regardless of whether it has a worktree. Both halves of
  // the identity, because the brief builder needs both — requiring an agent
  // nobody could build would wedge the run.
  // …and on a fix-audit round too (#10104). The posture's first draft
  // dropped Agent 0 here on the claim that the one Critical-grade fidelity
  // regression — a fix commit removing behaviour the issue required — is
  // the removed-behavior audit's territory (1b), which the round keeps. A
  // probe through the real pipeline disproved the claim in its canonical
  // shape: the published scope is assembled from `base..head`, and
  // behaviour the PR itself added is absent at the merge base and — once a
  // fix commit removes it — absent at head, so the removal appears on
  // NEITHER side: `removedLines` stays 0, `hasDeletions` drops 1b, and no
  // chunk territory displays it. Issue fidelity re-checks head against the
  // issue whatever the diff displays, so it is the one auditor that can
  // still see the class, and the round keeps it.
  // 日本語
  // issue との整合性確認には取得すべき PR が必要で、PR 番号はレビューが手元で解決したときだけ計画に入る。
  // 別リポジトリの軽量レビューでも Agent 0 は動く（純粋に GitHub API だけを使う）が、その計画は番号を持たないので、
  // ここでは要求できない。そう正直に扱い、要求しているふりはしない。
  // 「!== undefined」ではなく正の PR 番号を条件にする: `prNumber: null`、0、'' を持つ計画は「PR 未解決」であり、
  // そこで Agent 0 を要求すると、取得するもののない issue 担当のためにレビューを止めてしまう。
  // fetch-pr は番号を文字列（"6766"）で書くので、数値だけでなく数字の文字列も受け付ける。
  // typeof === 'number' だけを見ると、実際の PR レビューすべてから Agent 0 が落ちる。
  // pr-worktree に限らずどのモードでも: 別リポジトリの軽量計画も今は PR の識別情報を持つ（pr-context が成功したときだけ
  // plan-diff --pr/--repo で渡す）。PR のコンテキストを取得したレビューは、ワークツリーの有無にかかわらず issue 整合性の確認を負う。
  // 識別情報の両方（PR 番号と ownerRepo）を条件にするのは、指示書の生成に両方が要るため。誰も作れない担当を要求すると実行が行き詰まる。
  // …そして修正監査ラウンドでも同じ（#10104）。当初の案は、唯一の Critical 級の整合性の退行（issue が求めた振る舞いを修正コミットが
  // 削除する）は、ラウンドが維持する削除振る舞い監査（1b）の担当だとして、ここで Agent 0 を外していた。
  // 実際のパイプラインでの検証がその典型形で反証した: 公開される範囲は base..head から組み立てられ、PR 自身が追加した振る舞いは
  // マージベースに存在せず、修正コミットが削除すれば head にも存在しない。つまり削除はどちらの側にも現れず、removedLines は 0 のまま、
  // hasDeletions は 1b を外し、どのチャンクのテリトリーにも表示されない。issue 整合性は差分の表示にかかわらず head を issue と照合し直すので、
  // その種類の不具合を見られる唯一の監査担当であり、ラウンドはこれを維持する。
  if (isPositivePrNumber(plan.prNumber) && typeof plan.ownerRepo === 'string') {
    add('0');
  }

  if (isTerritoryFanOut(plan)) {
    // Step 3B: one agent per territory, plus the agents no territory can see. A
    // chunk agent owns every dimension *for its own lines*, so 1a and 2–6 do not
    // run as whole-diff agents here — but the test matrix does, because a chunk
    // agent sees either an implementation or its test, rarely both.
    // 日本語
    // ステップ 3B: テリトリーごとに 1 人、加えてどのテリトリーからも見えない担当。チャンク担当は「自分の行について」すべての観点を受け持つので、
    // 1a と 2〜6 はここでは差分全体の担当としては動かない。ただし test-matrix は動く。チャンク担当は実装かテストのどちらかしか見ないことが多いため。
    const chunks = Array.isArray(plan.chunks) ? plan.chunks : [];
    for (const c of chunks) {
      // 【補足】Number.isSafeInteger は unknown 型の値にも使え、整数でない ID（文字列など）を除外する。
      if (Number.isSafeInteger(c?.id)) {
        out.push({
          key: `chunk-${c.id}`,
          role: 'chunk',
          chunk: c.id as number,
        });
      }
    }
    add('test-matrix');
    // The counter-frame audit is a whole-diff question: the author's frame
    // spans territories, so no chunk agent can escape it from inside one —
    // and a chunked PR with a strong narrative is the MOST frame-capturable
    // shape there is. Gated by countersFrame like its 3A twin: the personas'
    // effort tier plus the PR identity the frame lives in.
    // 日本語
    // 逆フレーム監査は差分全体に関する問い: 作者の枠組みはテリトリーをまたぐので、どのチャンク担当も内側からは逃れられない。
    // しかも強い筋書きを持つ分割済み PR は、最も枠組みに捕らわれやすい形である。3A 側の同じ処理と同様に countersFrame で判定する
    // （ペルソナの effort 段階と、枠組みがある PR の識別情報）。
    if (countersFrame(plan)) add('6d');
  } else {
    // Step 3A: every dimension, each walking the whole diff.
    // ステップ 3A: すべての観点の担当が、それぞれ差分全体を通して見る。
    add('1a');
    add('2');
    // Code quality is three checklist slices, not one agent (see agent-briefs).
    // All three are required at every effort: the split exists because a single
    // agent holding the whole list finishes one item, so dropping two slices at
    // medium would not save a lens — it would restore the failure the split fixed.
    // 日本語
    // コード品質は 1 人ではなく 3 つのチェックリスト区分に分ける（agent-briefs 参照）。
    // 3 つすべてがどの effort でも必須: 分割したのは、全項目を持った 1 人の担当が 1 項目しか終えなかったためで、
    // medium で 2 区分を外しても観点が節約されるわけではなく、分割で直した失敗が戻るだけである。
    add('3a');
    add('3b');
    add('3c');
    add('4');
    add('5');
    // The three adversarial personas are a high-effort dimension. A `medium`
    // (balanced) review deliberately skips them, so they must not be *required*
    // either — otherwise `check-coverage` flags them missing and exits 3, and a
    // medium review of every small (3A) diff halts before Step 4. Only high
    // requires them. The effort is read from the plan the capturing command
    // wrote, never from a caller argument (see `RosterPlan.effort`).
    // 日本語
    // 3 つの敵対的ペルソナは high effort の観点。medium（バランス）のレビューは意図的に省くので、「必須」にもしてはならない。
    // さもないと check-coverage が欠落として exit 3 になり、小さな（3A）差分の medium レビューがすべてステップ 4 の前で止まる。
    // 要求するのは high だけ。effort は呼び出し側の引数ではなく、取得コマンドが書いた計画から読む（RosterPlan.effort 参照）。
    if (plan.effort !== 'medium') {
      add('6a');
      add('6b');
      add('6c');
      // The counter-frame audit joins the personas: like them it is a
      // depth pass over the whole diff, and its whole premise — attention
      // the author's narrative cannot steer — is the kind of coverage a
      // balanced review deliberately trades away (issue #9707, proposal 4).
      // 日本語
      // 逆フレーム監査もペルソナに加わる: ペルソナと同じく差分全体を深く見る担当であり、その前提（作者の筋書きに誘導されない注意）は、
      // バランス重視のレビューが意図的に手放す種類の網羅性である（issue #9707、提案 4）。
      if (countersFrame(plan)) add('6d');
      // The two checks promoted out of Agent 1a's line-by-line brief (#9788):
      // a checklist pattern-match and a structural routing expectation are
      // different attention modes from the walk, and folded into it they were
      // diluted by its rhythm. 1d always runs at high; 1e runs when the diff
      // signals a wrapping type — fail-safe, see `hasWrapperTypes`.
      // 日本語
      // Agent 1a の逐行チェック指示から独立させた 2 つの確認（#9788）: チェックリストのパターン照合と構造的な経路の期待は、
      // 逐行の読み進めとは異なる注意の向け方で、その中に混ぜると読み進めのリズムに薄められていた。
      // 1d は high で常に動く。1e は差分がラッパー型の兆候を示すときに動く（安全側に倒す。hasWrapperTypes 参照）。
      add('1d');
      if (hasWrapperTypes(plan)) add('1e');
    }
  }

  // Both topologies. 1b owns the deleted side; 1c owns the cross-file walk and
  // needs a tree to grep.
  // 両方の構成で動く担当。1b は削除された側を受け持つ。1c はファイル横断の追跡を受け持ち、grep するツリーが必要。
  if (hasDeletions(plan)) add('1b');
  // Instruction prose is executed, not read: a diff touching a file a future
  // agent follows as instructions owes the prose-execution audit — in both
  // topologies (a chunked PR touching SKILL.md still owes it) and at every
  // effort, because on a prompt-file diff it is the highest-yield agent there
  // is (issue #9707, proposal 3: #9655's two prose defects each fall out of a
  // single execution and fell out of none of twenty-five readings). It runs
  // the repository's own tooling, so like 1c and 7 it needs a tree.
  // 日本語
  // 指示文は読まれるのではなく実行される: 将来のエージェントが指示として従うファイルに触れる差分は、文章の実行監査（prose-exec）を負う。
  // 両方の構成（SKILL.md に触れる分割済み PR でも必要）で、どの effort でも。プロンプトファイルの差分では最も成果の多い担当だからである
  // （issue #9707、提案 3: #9655 の 2 つの文章上の欠陥は、それぞれ 1 回の実行で見つかり、25 回の読み取りでは 1 つも見つからなかった）。
  // リポジトリ自身のツールを動かすので、1c と 7 と同様にツリー（作業ツリー）が必要。
  if (mode !== 'diff-only' && hasPromptFiles(plan)) add('prose-exec');
  if (mode !== 'diff-only') {
    add('1c');
    add('7');
    // The executable-script lint is NOT an agent: the orchestrator runs
    // `qwen review script-lint` deterministically and `compose-review` reads its
    // report as the sole authority (see hasExecutableScript). There is no role to
    // require here — the gate enforces itself from the report, model out of the loop.
    // 日本語
    // 実行可能スクリプトのリントはエージェントではない: 取りまとめ役が `qwen review script-lint` を決定的に実行し、
    // compose-review がそのレポートを唯一の根拠として読む（hasExecutableScript 参照）。ここで要求する役割はなく、
    // ゲートはモデルを介さずレポートから自ら判定する。
  }

  // A largely-rewritten file is not reviewable as a diff: the two ends of an
  // invariant sit two thousand lines apart. Three agents, one checklist slice each
  // — measured, one agent holding all eight checks found one of five defects and
  // the same model split three ways found all five.
  //
  // **Step 3B only.** `heavy` is decided independently of topology (`lib/heavy.ts`):
  // a 300-line source file with ~120 changed lines clears the rewrite-ratio branch
  // while `srcDiffLines` stays under 500 — a Step 3A review. Step 3A launches no
  // invariant agents (its dimension agents each walk the whole diff, so they
  // already see both ends of a file), and the skill's 3A section never mentions
  // them. Requiring them there demanded agents the review was never meant to launch,
  // and `check-coverage` then exit-3'd an otherwise-complete small PR. Gate the loop
  // on the topology that actually runs them.
  // A heavy INTERACTION file keeps its invariant agents, even though its
  // chunk agent is briefed for the seam only.
  //
  // Skipping them was tempting and wrong. The premise was that an interaction
  // file's full-range slice is code the previous round already cleared — true
  // only while the MERGE BASE holds still between rounds. The anchor gate
  // validates `--since` against head history and rules nothing about the
  // base, so a BACKWARD base move — the author retargets the PR to an older
  // base, an ordinary GitHub operation — is accepted. `newBase..anchor` then
  // carries hunks no round has read, they arrive inside a heavy interaction
  // file's full-range slice, and these three agents are the only ones that
  // would have walked them. A clean verdict re-anchors past them for good.
  //
  // So the skip is off until the anchor can prove base continuity. It costs
  // three agents on a rare shape — heavy, unchanged since the anchor, and
  // importing something that moved — and it buys back the one direction this
  // whole design refuses to lose in.
  //
  // 日本語
  // 大部分が書き換えられたファイルは差分としてはレビューできない: 不変条件の両端が 2000 行離れていることもある。
  // 3 人の担当がチェックリストの 1 区分ずつを持つ。実測では、8 項目すべてを持った 1 人は 5 つの欠陥のうち 1 つしか見つけず、
  // 同じモデルを 3 つに分けると 5 つすべてを見つけた。
  //
  // **ステップ 3B のみ。** heavy は構成とは独立に決まる（lib/heavy.ts）: 変更約 120 行の 300 行のソースファイルは書き換え比率の条件を満たすが、
  // srcDiffLines は 500 未満のまま、つまりステップ 3A のレビューになる。ステップ 3A は不変条件担当を起動しない
  // （観点ごとの担当がそれぞれ差分全体を見るので、ファイルの両端は既に見えている）し、スキルの 3A の節もこれに触れない。
  // そこで要求すると、起動するつもりのない担当を要求することになり、check-coverage が本来完了している小さな PR を exit 3 にしていた。
  // 実際にそれを起動する構成でだけループを回す。
  // heavy な「相互作用ファイル」は、そのチャンク担当が接合部だけを指示されていても、不変条件担当を維持する。
  //
  // 省きたくなるが誤りだった。前提は「相互作用ファイルの全範囲のスライスは前回ラウンドが確認済みのコード」というものだが、
  // それが成り立つのはラウンド間でマージベースが動かない場合だけである。起点（anchor）のゲートは --since を head の履歴に対して検証するが、
  // ベースについては何も判定しないので、ベースが「過去へ」移動する場合（作者が PR の対象を古いベースへ変更する。GitHub の普通の操作）も受け入れる。
  // すると newBase..anchor にはどのラウンドも読んでいないハンクが入り、heavy な相互作用ファイルの全範囲スライスの中に現れる。
  // それを通して見るはずだったのはこの 3 人だけで、問題なしの判定が出れば起点はそれらを越えて永久に進んでしまう。
  //
  // したがって、起点がベースの連続性を証明できるようになるまで省略は無効にする。コストはまれな形（heavy で、起点以降変更がなく、
  // 移動した何かをインポートしている）での担当 3 人分で、この設計全体が決して負けを認めない方向の安全性を取り戻せる。
  if (isTerritoryFanOut(plan)) {
    for (const file of heavyFiles(plan)) {
      add('invariant-a', file);
      add('invariant-b', file);
      add('invariant-c', file);
    }
  }

  // 【補足】リポジトリコンテキスト（repository-context.ts）が要求する役割を、方針（effort・構成・モード）が許す場合に限り追加する。
  // 同じ役割がファイル指定なしで既に入っていれば重複させない。`?? []` はコンテキストがない（null）ときに空配列で回すため。
  const repositoryContext = repositoryContextOf(plan);
  for (const role of repositoryContext?.requiredAgents ?? []) {
    if (!contextRoleRunsInThisReview(role, plan, mode)) continue;
    if (!out.some((agent) => agent.role === role && agent.file === undefined)) {
      add(role);
    }
  }

  return out;
}

/**
 * A repository context may REQUIRE an agent this review's policy already runs;
 * it may not override the policy. The effort gate, the topology split, and the
 * mode are cost and capability decisions the roster owns — a manifest naming a
 * role they exclude would otherwise silently inflate a medium review with the
 * adversarial personas, re-add whole-diff walkers to a chunked 3B fan-out, or
 * demand a tree-grepping tracer from a review that has no tree.
 *
 * 日本語
 * リポジトリコンテキストは、このレビューの方針が既に実行する担当を「要求」できるが、方針を上書きすることはできない。
 * effort の判定、構成の分岐、モードは担当一覧が持つコストと実行能力の判断である。それらが除外する役割をマニフェストが指名できると、
 * medium のレビューに敵対的ペルソナを黙って追加したり、分割済みの 3B 分担に差分全体の担当を戻したり、
 * ツリーのないレビューに grep 追跡担当を要求したりしてしまう。
 */
export function contextRoleRunsInThisReview(
  role: RepositoryContextRoleId,
  plan: RosterPlan,
  mode: ReviewMode,
): boolean {
  const fanOut = isTerritoryFanOut(plan);
  switch (role) {
    case '6a':
    case '6b':
    case '6c':
      return !fanOut && plan.effort !== 'medium';
    case '6d':
      // Whole-diff in both topologies — the frame spans territories — but a
      // manifest cannot conjure a frame: no PR identity, no counter-frame.
      // 日本語
      // 両方の構成で差分全体を見る（枠組みはテリトリーをまたぐ）が、マニフェストが枠組みを作り出すことはできない: PR の識別情報がなければ逆フレーム監査もない。
      return countersFrame(plan);
    case 'test-matrix':
      return fanOut;
    case '1c':
      return mode !== 'diff-only';
    case 'prose-exec':
      // Both topologies, every effort, prompt files or not — whether it has
      // work is the diff's business (hasPromptFiles), not the policy's: a
      // manifest may require it back where the path detector misses, which
      // is the escape hatch `isPromptPath`'s doc comment promises. The one
      // policy line is capability: never without a tree to run the
      // repository's tooling in (the same line 1c and 7 draw).
      // 日本語
      // 両方の構成、どの effort でも、プロンプトファイルの有無を問わない。仕事があるかは差分の問題（hasPromptFiles）であって方針の問題ではない:
      // パス判定が見逃す場合にマニフェストが要求し直せることは、isPromptPath の doc コメントが約束する逃げ道である。
      // 方針として引く唯一の線は実行能力で、リポジトリのツールを動かすツリーがなければ動かさない（1c と 7 と同じ線）。
      return mode !== 'diff-only';
    case '1b':
      // Both topologies run the removed-behavior audit; whether it has work is
      // the diff's business (hasDeletions), not the policy's.
      // 両方の構成で削除振る舞い監査を実行する。仕事があるかは差分の問題（hasDeletions）であって方針の問題ではない。
      return true;
    default:
      // Whole-diff dimension walkers exist only in Step 3A; a 3B chunk agent
      // already owns every dimension for its own lines.
      // 差分全体を見る観点担当はステップ 3A にしか存在しない。3B のチャンク担当は自分の行についてすべての観点を既に受け持つ。
      return !fanOut;
  }
}
