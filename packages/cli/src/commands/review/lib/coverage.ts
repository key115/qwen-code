/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Coverage, computed from the harness's records rather than accepted from the
// caller.
//
// This is shared by `check-coverage` (which stops the run) and `compose-review`
// (which caps the verdict) deliberately. The old shape had `check-coverage` write
// a report and `compose-review` take a `coverage` **field in a JSON the model
// writes** — so hardening the first while the second still believed a hand-typed
// `{"ok": true}` would have moved the forgery one hop downstream and made it
// cheaper: one object instead of eighteen fabricated receipts. A caller cannot
// forge what it cannot supply, so neither of them is given the answer. They both
// derive it.
//
// **What a chunk being "covered" means here, and what it used to mean.** The
// first version asked one question of the transcript: did an agent whose launch
// prompt said `chunk 3 of 18` make at least one successful tool call? That model
// had two holes, and dogfooding walked into both.
//
//   - It could only see a **territory agent**. Step 3B assigns one agent per chunk
//     and their prompts say so; Step 3A — the topology *most* pull requests get,
//     and which the skill explicitly says has no receipts — assigns every dimension
//     agent the whole diff, and no agent's prompt names a chunk. Run against a real
//     Step 3A review in which fifteen agents each opened the diff, walked both
//     chunks and filed findings, this file returned `0/2 chunk(s) reviewed …
//     Nobody read those lines` — in the same breath as `16 agent(s) ran; 16 did
//     work`. `compose-review` runs the same computation on the way to the verdict,
//     so a flawless small-PR review was capped away from Approve and told, in the
//     body it would have posted to the pull request, that nobody had read it. Both
//     sentences cannot be true. The false one is the one this file wrote.
//
//   - It credited **any** successful tool call. A `glob` for test files is a
//     successful tool call. What a review has to be able to say is not that an
//     agent did something, but that someone opened the lines it is about to
//     certify.
//
// So coverage is no longer a claim an agent makes about a chunk. It is the
// intersection of two things the harness wrote down: the **lines the agent was
// pointed at** (its launch prompt, recorded at launch, before the model spoke) and
// the fact that it **opened the diff** (a successful tool call whose arguments
// named the diff file). Both are topology-blind. A territory agent is pointed at
// one chunk; a Step 3A dimension agent is pointed at all of them; a reverse-audit
// agent is pointed at none, and is credited only with the ranges it demonstrably
// read.
//
// What this proves, and what it does not: that an agent was given the lines and
// opened the file. Not that it read every byte — no check can, and pretending
// otherwise is how the receipts became theatre. The paging rule is what covers the
// rest, and it is now in the prompt, in code.
//
// 日本語
// 網羅（coverage）は、呼び出し側の申告を受け入れるのではなく、ハーネス（harness）自身の
// 記録から計算する。
//
// これを `check-coverage`（実行を止める）と `compose-review`（判定に上限をかける）で共有
// しているのは意図的である。以前の形では `check-coverage` がレポートを書き、`compose-review`
// は**モデルが書く JSON の** `coverage` フィールドを受け取っていた。だから前者を強化しても、
// 後者が手書きの `{"ok": true}` を信じ続ける限り、偽造は 1 段下流に移るだけで、しかも安く
// なっていた（18 個の偽の受領証の代わりにオブジェクト 1 つで済む）。呼び出し側は自分が
// 供給できないものは偽造できないので、どちらにも答えを渡さない。両者とも自分で導出する。
//
// **ここでチャンクが「網羅された」とは何を意味するか、以前は何を意味していたか。** 最初の
// 版はトランスクリプトに 1 つの問いをしていた: 起動プロンプトに `chunk 3 of 18` と書かれた
// エージェントが、少なくとも 1 回ツール呼び出しに成功したか。このモデルには穴が 2 つあり、
// 実運用（dogfooding）で両方にはまった。
//
//   - **担当範囲エージェント（territory agent）**しか見えなかった。Step 3B はチャンクごとに
//     1 体を割り当て、プロンプトにもそう書く。Step 3A — *大半の* PR が受ける構成で、スキルが
//     受領証なしと明言しているもの — は各観点（dimension）エージェントに差分全体を割り当て、
//     どのプロンプトもチャンクを名指ししない。15 体がそれぞれ差分を開き、両チャンクを確認し、
//     指摘を出した実際の Step 3A レビューに対して、このファイルは `0/2 chunk(s) reviewed …
//     Nobody read those lines` を返した — `16 agent(s) ran; 16 did work` と同時に。
//     `compose-review` は判定に至る途中で同じ計算をするので、完璧な小規模 PR のレビューが
//     Approve から引き下げられ、PR に投稿するはずの本文で「誰も読んでいない」と書かれた。
//     両方の文が同時に正しいことはあり得ない。誤っていたのはこのファイルが書いた方である。
//
//   - 成功した**どんな**ツール呼び出しも認めていた。テストファイルを探す `glob` も成功した
//     ツール呼び出しである。レビューが言えなければならないのは、エージェントが何かをした
//     ことではなく、これから保証する行を誰かが開いたことである。
//
// そこで網羅は、もはやエージェントがチャンクについて行う主張ではない。ハーネスが記録した
// 2 つのものの共通部分である: エージェントが**指し示された行**（起動プロンプト。モデルが
// 発言する前、起動時に記録される）と、エージェントが**差分を開いた**という事実（引数に差分
// ファイルを指定した成功したツール呼び出し）。どちらも構成に依存しない。担当範囲エージェントは
// 1 チャンクを、Step 3A の観点エージェントは全チャンクを指し示され、逆監査エージェントは
// どれも指し示されず、実際に読んだことを示せる範囲だけが認められる。
//
// これが証明すること、しないこと: エージェントに行が渡され、ファイルを開いたこと。全バイトを
// 読んだことではない — どんな検査にもそれはできず、できるふりをしたことで受領証は茶番に
// なった。残りを担うのはページ送りの規則で、それは今やプロンプトの中、コードの中にある。

// 【補足】このファイルの役割: /review の「網羅」と「検証・逆監査の欠落」をトランスクリプト
// （サブエージェントの実行記録）とプロンプト記録から計算する。
// - coverageFromTranscripts(): 各チャンクが読まれたか、必須エージェントが起動されたか、
//   ブリーフ（brief: 指示書ファイル）が読まれたか等を判定し、CoverageFromTranscripts を返す。
// - verificationGaps(): Step 4（検証）と Step 5（逆監査）の欠落を判定する。
// 主な呼び出し元: packages/cli/src/commands/review/check-coverage.ts（不足なら実行を止める）、
// compose-review.ts（判定の上限と開示文）、recover-findings.ts。
// 関連: lib/transcripts.ts（トランスクリプト読み取り）、lib/prompt-record.ts（起動プロンプトの記録）、
// lib/roster.ts（必須エージェントの一覧）、lib/deadline.ts（時間予算）。

import { readFileSync, statSync } from 'node:fs';
import { DOCS_NAV_PROFILE } from './docs-nav-profile.js';
import {
  readRunTranscripts,
  wasGivenTheDiff,
  TranscriptsUnavailableError,
  type AgentRecord,
} from './transcripts.js';
import {
  readRecordedPrompts,
  wasDeliveredVerbatim,
  briefPath,
  findingsPointerOf,
  findingsFilePath,
  recordedPromptPath,
} from './prompt-record.js';
import {
  declaresOwnUncoverable,
  openedBrief,
  readFindingsPointer,
} from './certification.js';
import {
  requiredAgents,
  type RequiredAgent,
  type RosterPlan,
} from './roster.js';
import { BRIEFS } from './agent-briefs.js';
import { labelFromLaunchPrompt } from './agent-identity.js';
import { chunkIdsProblem } from './diff-plan.js';
import {
  cheapestRebuildAdmissionSeconds,
  minutesPhrase,
  minutesText,
  wallLeftText,
  readBudgetStop,
  reverseAuditBudgetExhausted,
  verifyBudgetExhausted,
} from './deadline.js';
import { budgetGapDisclosures } from './budget.js';
import { inertPath } from './paths.js';
import { selectionDrift, type SelectionDrift } from './selection.js';
import { shellQuotePath } from './shell-quote.js';

// 【補足】coverageFromTranscripts() の結果。check-coverage.ts は ok で実行継続を判断し、
// compose-review.ts は disclosures などで本文の開示と判定の上限を決める。
export interface CoverageFromTranscripts {
  /** True only when every chunk was reviewed by an agent that could and did. （すべてのチャンクを、読める状態にあり実際に読んだエージェントがレビューした場合だけ true。） */
  ok: boolean;
  /** How many subagent transcripts the harness wrote for this run. （この実行でハーネスが書いたサブエージェントのトランスクリプト数。） */
  agents: number;
  /**
   * Agents whose certified work came from an EARLIER attempt's session — a
   * resumed run crediting the interrupted attempt's evidence. Zero on any run
   * that never resumed; reading the prior directory grants nothing by itself.
   *
   * The bar is a STRICT SUBSET of the live credit bars, deliberately: a
   * verbatim-delivered CLI prompt plus an opened brief or diff, with none of
   * the drift rescues. Those rescues exist so a run is not made to relaunch
   * agents over a normalized word — they protect work this run can still
   * see. This number only reports how much a continuation reused, it caps
   * nothing (compose-review renders it as a non-capping note), so it should
   * under-claim rather than announce reuse the pairing cannot fully vouch
   * for. Coverage itself still applies its own rescue-inclusive bars to the
   * same records, so nothing is under-credited where credit decides
   * anything.
   *
   * 日本語
   * 認定された作業が*以前の*試行のセッションに由来するエージェントの数 — 再開した実行が、
   * 中断した試行の証拠を認めたもの。一度も再開していない実行では 0。以前のディレクトリを
   * 読むだけでは何も認めない。
   *
   * 基準は、現在の実行で認める基準の*厳密な部分集合*にしてある（意図的）: CLI が作った
   * プロンプトがそのまま届き、さらにブリーフか差分を開いていること。ずれ（drift）を救済する
   * 規則は一切適用しない。救済規則は、単語 1 つの正規化のためにエージェントを再起動させない
   * ためのもので、この実行がまだ見られる作業を守る。この数は続行がどれだけ再利用したかを
   * 報告するだけで何にも上限をかけない（compose-review は上限をかけない注記として表示する）
   * ので、対応付けが完全に保証できない再利用を宣言するより、少なめに言うべきである。網羅
   * そのものは同じ記録に救済込みの独自の基準を適用するので、認定が何かを決める場面で少なく
   * 認められることはない。
   */
  recoveredAgents: number;
  /**
   * Chunk agents launched with a prompt that never named the diff.
   *
   * They cannot have read it. This is not a whiff and must not be reported as
   * one: relaunching an agent whose prompt has no diff in it produces a second
   * agent that also cannot read the diff. The prompt is the defect.
   *
   * 日本語
   * 差分を一度も名指ししないプロンプトで起動されたチャンクエージェント。
   *
   * 差分を読めたはずがない。これは空振り（whiff）ではなく、そう報告してもいけない。差分の
   * 入っていないプロンプトでエージェントを再起動しても、やはり差分を読めない 2 体目が
   * できるだけである。欠陥はプロンプトにある。
   */
  blindAgents: string[];
  /** Agents that made no successful tool call: they read nothing. （成功したツール呼び出しが 1 回もないエージェント。何も読んでいない。） */
  idleAgents: string[];
  /**
   * Agents pointed at diff lines that never opened the diff.
   *
   * They worked — they just worked on something else. An agent handed chunk 3 and
   * a diff path, which then spends its run grepping the source tree, has reviewed
   * the post-change file and not the change. The old check credited it: any one
   * successful call was enough.
   *
   * 日本語
   * 差分の行を指し示されたのに、差分を一度も開かなかったエージェント。
   *
   * 働いてはいた — ただ別のものに対して。チャンク 3 と差分のパスを渡されたのに、実行中ずっと
   * ソースツリーを grep していたエージェントは、変更ではなく変更後のファイルをレビューした
   * ことになる。以前の検査はこれを認めていた。成功した呼び出しが 1 回あれば十分だったから。
   */
  unopenedAgents: string[];
  /**
   * Chunks whose agent got something other than the prompt the CLI built for it.
   *
   * "Pass what it prints to the agent verbatim" is prose, and prose is what this
   * skill keeps discovering it cannot rely on. Dogfooded, the orchestrator invoked
   * `agent-prompt` for all five chunks and then **paraphrased** what came back:
   * the delivered prompt had dropped the instruction not to recite a stock
   * sentence, dropped the half-read warning, and replaced the project's review
   * rules with a three-sentence summary of its own.
   *
   * 日本語
   * CLI が作ったものとは別のプロンプトをエージェントが受け取ったチャンク。
   *
   * 「出力をそのままエージェントに渡せ」は散文の指示であり、このスキルは散文に頼れない
   * ことを繰り返し発見している。実運用では、オーケストレーターが 5 チャンクすべてに
   * `agent-prompt` を呼んだ後、返ってきたものを**言い換えて**いた。届いたプロンプトからは
   * 定型文を復唱するなという指示と、半分しか読んでいないことへの警告が消え、プロジェクトの
   * レビュー規則は独自の 3 文の要約に置き換わっていた。
   */
  rewrittenPrompts: string[];
  /**
   * Launches whose prompt drifted from the built block while the payload
   * provably arrived anyway: the transcript shows the agent opened the brief
   * the block points at and did the work (a chunk agent also opened the
   * diff). The brief is where the method, the severity bar and the project
   * rules live — the launch prompt is a pointer to it — so a drifted pointer
   * with a proven brief-read is a NOTE, never a failure and never a
   * relaunch. Measured: a model asked to copy twelve blocks normalized one
   * word in every block's tail ("you" → "it"), every role failed the
   * verbatim match, and the run relaunched all twelve agents — the most
   * expensive repair in the pipeline, spent redelivering text the agents had
   * already acted on.
   *
   * 日本語
   * プロンプトは作られたブロックからずれたが、内容が届いたことは証明できる起動。トランスクリプト
   * から、エージェントがブロックの指すブリーフを開いて作業したことが分かる（チャンク
   * エージェントなら差分も開いた）。手法・重大度の基準・プロジェクトの規則はブリーフにあり、
   * 起動プロンプトはそれへのポインタにすぎない。だからずれたポインタでもブリーフを読んだと
   * 証明できれば NOTE（注記）であり、失敗でも再起動の理由でもない。計測: 12 個のブロックの
   * コピーを頼まれたモデルが各ブロックの末尾で単語を 1 つ正規化し（"you" → "it"）、すべての
   * 役割が完全一致に失敗して、実行は 12 体すべてを再起動した — パイプラインで最も高価な修復を、
   * エージェントがすでに実行済みの文面を再配達するのに費やした。
   */
  driftedLaunches: string[];
  /**
   * Agents the plan requires that this review did not launch.
   *
   * Every other field here asks a question of an agent that ran. An agent that did
   * not run leaves no transcript to ask, so its absence is invisible — which is how
   * a real PR review shipped having never launched Agent 0 at all, on a review whose
   * job includes asking whether the PR fixes the thing it claims to. The roster is
   * derived from the plan; nothing in it is supplied by the caller.
   *
   * 日本語
   * 計画が必要とするのに、このレビューが起動しなかったエージェント。
   *
   * ここの他のフィールドはすべて、実行されたエージェントに問いを投げる。実行されなかった
   * エージェントは問うべきトランスクリプトを残さないので、その不在は見えない — 実際の PR
   * レビューが Agent 0 を一度も起動せずに出荷されたのもそのためで、そのレビューの仕事には
   * 「PR が主張する問題を本当に修正しているか」を問うことも含まれていた。ロスターは計画から
   * 導出され、呼び出し側が供給するものは何もない。
   */
  missingRoles: string[];
  /**
   * The exact `agent-prompt` selector that rebuilds each missing brief, in the
   * same order as its `missingRoles` entries would list them per-role. For
   * stderr, never for the body: a human-facing label does not name its role id.
   *
   * 日本語
   * 欠けている各ブリーフを作り直す `agent-prompt` のセレクターそのもの。`missingRoles` の
   * エントリを役割ごとに並べたときと同じ順序。stderr 用で本文には使わない（人向けのラベルは
   * 役割 ID を含まないため）。
   */
  missingRoleSelectors: string[];
  /**
   * Required agents that never opened the brief they were pointed at.
   *
   * The launch prompt names the brief rather than containing it — a 4 652-character
   * prompt is not something an orchestrator pastes twelve times, and the run that
   * was asked to delivered 2 893 characters of it. So the instructions arrive only
   * if the agent reads the file. Whether it did is a tool call, and the harness
   * wrote it down.
   *
   * 日本語
   * 指し示されたブリーフを一度も開かなかった必須エージェント。
   *
   * 起動プロンプトはブリーフを含むのではなく名指しする — 4 652 文字のプロンプトはオーケストレーター
   * が 12 回貼り付けるものではなく、実際に頼まれた実行はそのうち 2 893 文字しか届けなかった。
   * だから指示はエージェントがファイルを読んだときにだけ届く。読んだかどうかはツール呼び出し
   * であり、ハーネスがそれを記録している。
   */
  unreadBriefs: string[];
  /** Chunk ids no working agent covered. （作業したどのエージェントも網羅しなかったチャンク ID。） */
  missingChunks: number[];
  /** Chunk ids an agent declared unreachable. （エージェントが到達不能と宣言したチャンク ID。） */
  uncoverableChunks: number[];
  /**
   * Chunk ids an agent declared unreachable that this plan does NOT carry —
   * a record launched as `chunk 9 of 12` over a plan of two.
   *
   * The other half of what `uncoverableChunks` used to hold: the two are
   * split by one test, under the same supersession guard, so their union is
   * exactly the set main computed and `ok` is what it was. Kept out of
   * `uncoverableChunks` because the id is not a chunk of this plan — listed
   * there it was counted as a section of the diff, in the summary's
   * denominator and in the posted body. Kept in the report, and in `ok`,
   * because the declaration may still be evidence about this diff: a
   * record passes the plan's mtime fence when its transcript was written
   * after the plan, and a planned chunk is credited to any agent pointed at
   * its lines that opened the diff at all, which does not show that agent
   * reached the line this one could not.
   *
   * Ids, not records, like the list beside it: a chunk agent's label IS its
   * chunk id, so two declarers of one id are one entry here as they were
   * one entry there.
   *
   * 日本語
   * エージェントが到達不能と宣言したが、この計画に*存在しない*チャンク ID — 2 チャンクの
   * 計画に対して `chunk 9 of 12` として起動された記録など。
   *
   * 以前 `uncoverableChunks` が持っていたもののもう半分: 両者は同じ置き換え（supersession）
   * ガードの下で 1 つの検査によって分けられるので、和集合は main が計算していた集合と
   * ちょうど一致し、`ok` も以前と同じになる。`uncoverableChunks` から外したのは、その ID が
   * この計画のチャンクではないからである — そこに並べると差分の 1 区画として、要約の分母
   * にも投稿本文にも数えられていた。レポートと `ok` には残す。宣言はなおこの差分についての
   * 証拠であり得るからである。記録は、トランスクリプトが計画より後に書かれていれば計画の
   * mtime による区切りを通過し、計画上のチャンクは、その行を指し示されて差分を少しでも
   * 開いたエージェントなら誰にでも認められる。それはそのエージェントが、この宣言者が
   * 到達できなかった行に到達したことを示さない。
   *
   * 隣のリストと同じく記録ではなく ID: チャンクエージェントのラベルはチャンク ID そのもの
   * なので、同じ ID の宣言者 2 体は、あちらで 1 エントリだったのと同様にここでも 1 エントリ。
   */
  unplannedDeclarations: number[];
  /**
   * `Budget gap: <the check>` lines parsed from agent returns — the fixed
   * disclosure format the tool-budget brief mandates when an agent's soft
   * ceiling stopped a check it wanted. Detection is deterministic (this
   * parse); the RULING stays with the orchestrator, exactly as it does for
   * whiffs: a gap naming an incomplete required trace joins
   * `unreviewedDimensions` and caps Approve, a gap naming optional depth is
   * disclosed in the report. An empty list on a budgeted run means no agent
   * hit its ceiling mid-check.
   *
   * 日本語
   * エージェントの返答から解析した `Budget gap: <検査>` 行 — ツール予算のブリーフが、
   * エージェントのソフト上限が望んだ検査を止めたときに義務付ける固定の開示形式。検出は
   * 決定的（この解析）だが、*判定*は空振りの場合と同じくオーケストレーターに任せる:
   * 未完了の必須トレースを示す欠落は `unreviewedDimensions` に加わって Approve に上限を
   * かけ、任意の深掘りを示す欠落はレポートで開示する。予算付きの実行で空なら、検査途中で
   * 上限に達したエージェントはいない。
   */
  budgetGaps: Array<{ agent: string; gaps: string[] }>;
  /** Chunk ids a working agent actually reviewed. （作業したエージェントが実際にレビューしたチャンク ID。） */
  coveredChunks: number[];
  /**
   * The pre-formed disclosure entries (`rewrittenPrompts`, `missingRoles`,
   * `unreadBriefs`), as `{subject, reason}` pairs in push order — for
   * `compose-review`, which dedupes caller echoes by subject and groups
   * same-reason subjects into one sentence. The prose twins above remain for
   * the stderr formatting; REPARSING them was the bug: a reason is free-form
   * text (labels carry ` — ` for an invariant's file, error interpolations
   * can carry anything), so a subject/reason boundary recovered from rendered
   * prose garbles exactly the entries it matters for.
   *
   * 日本語
   * あらかじめ組み立てた開示エントリ（`rewrittenPrompts`、`missingRoles`、`unreadBriefs`）を、
   * 追加順の `{subject, reason}` の組として持つ — `compose-review` 用で、呼び出し側の重複を
   * subject で除き、同じ reason の subject を 1 文にまとめる。上の散文版は stderr の整形用に
   * 残す。それを*再解析*したのが不具合だった: reason は自由記述（ラベルには不変条件の
   * ファイルを示す ` — ` が入り、エラーの埋め込みには何でも入り得る）なので、表示済みの
   * 散文から subject と reason の境界を復元すると、まさに重要なエントリが壊れる。
   */
  disclosures: Array<{
    subject: string;
    reason: string;
    /**
     * The subject, said in the POSTED body's register (`Brief.publicLabel`) —
     * absent when the internal subject already is that register (`chunk N`
     * is translated downstream by `describeChunkGap`; `every dimension`,
     * `coverage` and the Step 4/5 subjects are plain English). The internal
     * `subject` stays the dedup and certification key, and the stderr twin
     * keeps it: the codename is the selector an operator acts on.
     *
     * 日本語
     * *投稿*本文の言い回しで表した subject（`Brief.publicLabel`）。内部の subject がすでに
     * その言い回しなら存在しない（`chunk N` は下流の `describeChunkGap` が訳し、`every
     * dimension`、`coverage`、Step 4/5 の subject は普通の英語）。内部の `subject` は重複排除と
     * 認定のキーのままで、stderr 版もそれを使う。コード名は運用者が操作に使うセレクターだから。
     */
    publicSubject?: string;
    /**
     * The reason for the POSTED body, when the internal one carries something
     * only an operator can use — today, the unread brief's filesystem path.
     *
     * 日本語
     * 内部の reason が運用者にしか使えないもの（現状では未読ブリーフのファイルシステム上の
     * パス）を含む場合の、*投稿*本文用の reason。
     */
    publicReason?: string;
    /**
     * The printed subject and reason, for the Chinese half of a bilingual
     * body (the plan's `prDescriptionHasHan`). `subjectZh` is absent for
     * chunk subjects — the chunk collapse translates those — and for
     * subjects with no Chinese variant the renderer falls back to the
     * English text rather than dropping the disclosure.
     *
     * 日本語
     * 2 言語の本文（計画の `prDescriptionHasHan`）の中国語部分で表示する subject と reason。
     * チャンクの subject には `subjectZh` がない（チャンクの集約処理が訳す）。中国語版のない
     * subject では、表示側は開示を落とさず英語の文面にフォールバックする。
     */
    subjectZh?: string;
    reasonZh?: string;
  }>;
  /**
   * Every planned chunk with the source files it covers, in plan order — the
   * body renderer's translation table. A chunk id is the run's own
   * bookkeeping: it selects a rebuild command on stderr, and nothing on the PR
   * page maps it to code, so the POSTED body names files (the author's units)
   * or counts against this list's length instead. The ids themselves stay in
   * the structural entries — the caps, the dedup and the remediation
   * selectors all still key on them. `files` is empty for a plan written
   * before chunks carried them.
   *
   * 日本語
   * 計画上のすべてのチャンクと、それが覆うソースファイル（計画順）— 本文表示側の変換表。
   * チャンク ID はこの実行自身の管理用で、stderr では再ビルドのコマンドを選ぶのに使うが、PR
   * のページ上にそれをコードに対応付けるものはない。だから*投稿*本文はファイル（作者の単位）
   * を名指しするか、このリストの長さに対する件数を示す。ID 自体は構造化エントリに残る —
   * 上限、重複排除、修復のセレクターはすべて ID をキーにしている。チャンクがファイルを持つ
   * 前に書かれた計画では `files` は空。
   */
  plannedChunks: Array<{ id: number; files: string[] }>;
  /**
   * What the plan's recorded identity said when it was checked against the
   * diff on disk — see lib/selection.ts — or `null` when it matched, and when
   * the plan predates the field and carries none.
   *
   * REPORTED, and nothing else: it is not a conjunct of `ok`, and no chunk's
   * outcome reads it. The check has never fired on a real run, so its
   * false-positive rate is unknown, and an unmeasured predicate does not get
   * to refuse a review.
   *
   * 日本語
   * 計画に記録された識別情報を、ディスク上の差分と照合したときの結果 — lib/selection.ts を
   * 参照。一致した場合と、計画がこのフィールドより古く何も持たない場合は `null`。
   *
   * *報告するだけ*である: `ok` の条件の 1 つではなく、どのチャンクの結果もこれを読まない。
   * この検査は実際の実行で一度も発動したことがなく、誤検知率が分からない。計測されていない
   * 述語にレビューを拒否する資格はない。
   */
  selectionDrift: string | null;
}

/** The plan, as far as coverage needs it. The roster reads more of it — see RosterPlan. （網羅の計算に必要な範囲での計画。ロスターはさらに多くを読む — RosterPlan を参照。） */
interface Plan {
  reviewProfile?: unknown;
  diffPathAbsolute: string;
  chunks: Array<{
    id: number;
    startLine: number;
    endLine: number;
    files?: Array<{ path: string }>;
  }>;
  /**
   * What the plan was computed from — see lib/selection.ts. `unknown`, not
   * `SelectionIdentity`: this is parsed JSON, a plan written before the field
   * existed carries none, and `selectionDrift` is what decides whether what
   * is here can be read.
   *
   * 日本語
   * 計画の計算元 — lib/selection.ts を参照。`SelectionIdentity` ではなく `unknown` にしている:
   * これは解析した JSON であり、このフィールドより前に書かれた計画は何も持たず、ここにあるもの
   * を読めるかどうかは `selectionDrift` が決めるからである。
   */
  selection?: unknown;
}

// 【補足】計画 JSON を読み、最低限の形（diffPathAbsolute と chunks[]、正しいチャンク ID）を
// 検証して、計画と mtime（実行エポックとして使う）を返す。形が不正なら例外を投げる。
function readPlan(path: string): { plan: Plan; mtimeMs: number } {
  const plan = JSON.parse(readFileSync(path, 'utf8')) as Plan;
  if (typeof plan?.diffPathAbsolute !== 'string' || !plan.diffPathAbsolute) {
    throw new Error(`coverage: ${path} has no diffPathAbsolute`);
  }
  if (!Array.isArray(plan.chunks) || plan.chunks.length === 0) {
    throw new Error(`coverage: ${path} has no chunks[]`);
  }
  // Chunk ids are matched against what the launch prompts say and rendered into
  // the review body. A non-integer or duplicate id would silently never match,
  // and the chunk it stands for would be reported as unreviewed forever.
  // チャンク ID は起動プロンプトの記述と照合され、レビュー本文にも表示される。整数でない
  // ID や重複した ID は黙って一致しなくなり、それが表すチャンクは永久に未レビューと報告される。
  const problem = chunkIdsProblem(plan.chunks.map((c) => c?.id));
  if (problem) {
    throw new Error(`coverage: ${path} has ${problem}`);
  }
  return { plan, mtimeMs: statSync(path).mtimeMs };
}

/**
 * Does the plan still describe the diff it was planned over? Reported, never
 * thrown — see `selectionDrift`'s own note on why an unmeasured predicate
 * does not get to refuse a review. "Never thrown" is literal: whatever goes
 * wrong in here comes back as a sentence, because a throw out of the coverage
 * walk is a coverage failure, and that caps.
 *
 * Its own function rather than part of `readPlan`, because only the coverage
 * walk reports it: `verificationGaps` reads the same plan and would hash the
 * whole diff a second time per compose for a result it discards.
 *
 * `null` means the identity was checked and everything matched, so a diff
 * that cannot be read is not `null` on a plan that carries an identity. An
 * identity-less plan checks nothing and stays `null` — the same absence rule
 * `selectionDrift` itself states.
 *
 * 日本語
 * 計画は、計画時の差分をまだ表しているか。報告するだけで例外は投げない — 計測されていない
 * 述語にレビューを拒否する資格がない理由は `selectionDrift` 自身の注記を参照。「例外を投げ
 * ない」は文字どおりで、ここで何が失敗しても文として返す。網羅の走査から例外が飛び出せば
 * 網羅の失敗となり、上限がかかってしまうからである。
 *
 * `readPlan` に含めず独立した関数にしているのは、これを報告するのが網羅の走査だけだから
 * である。`verificationGaps` も同じ計画を読むが、捨てる結果のために compose のたびに差分全体を
 * もう一度ハッシュすることになる。
 *
 * `null` は識別情報を検査してすべて一致したことを意味する。だから識別情報を持つ計画で差分が
 * 読めなければ `null` にはならない。識別情報のない計画は何も検査せず `null` のまま —
 * `selectionDrift` 自身が述べるのと同じ不在の規則である。
 */
function planSelectionDrift(plan: Plan): SelectionDrift {
  const identity = plan.selection;
  if (identity === undefined || identity === null) return null;
  // The path is the plan's, and a plan is a file anything can write. It goes
  // through `inertPath` so a control character in it cannot open a second
  // stderr line or reach the terminal as an escape sequence; it is cut to a
  // length a path has any business being, because this string travels to
  // stderr, the composed verdict and the run result; and it is quoted, so
  // prose inside it reads as part of a path and not as the message.
  // パスは計画のもので、計画は何者でも書けるファイルである。そこで `inertPath` を通し、
  // 制御文字が stderr に 2 行目を作ったり、エスケープシーケンスとして端末に届いたりしない
  // ようにする。この文字列は stderr、作成された判定、実行結果へ渡るので、パスとして妥当な
  // 長さに切り詰める。さらに引用符で囲み、中に含まれる文章がメッセージではなくパスの一部と
  // して読まれるようにする。
  const shown = inertPath(plan.diffPathAbsolute);
  const at = JSON.stringify(
    shown.length > 300 ? `${shown.slice(0, 300)}…` : shown,
  );
  try {
    let diffText: string;
    try {
      // Read the way `diffHashOf` already reads this same path — one plain
      // read, as bytes, decoded the way every capture command decoded what it
      // chunked. Deliberately no cleverer than that precedent: in
      // `compose-review`, whatever can make this read misbehave already
      // makes that one misbehave whenever a script-lint or test-plan report
      // is present. `check-coverage` did not open the diff before; it gains
      // this one read.
      // `diffHashOf` が同じパスを読むのと同じ方法で読む — 単純な 1 回の読み取りをバイトで行い、
      // 各取得コマンドがチャンク分割した内容をデコードしたのと同じ方法でデコードする。意図的に
      // その前例より凝ったことはしない: `compose-review` では、この読み取りを誤動作させ得るもの
      // は、script-lint やテスト計画のレポートがあるとき、すでにあちらの読み取りも誤動作させて
      // いる。`check-coverage` は以前は差分を開いていなかったので、この 1 回の読み取りが増える。
      diffText = readFileSync(plan.diffPathAbsolute).toString('utf8');
    } catch (err) {
      // The cause picks the repair. Every capture command writes a regular
      // file, so a path that is now MISSING, or now something that cannot be
      // read as a file at all, holds a file that was removed or replaced: the
      // mutation the identity exists to catch, and re-capturing is its
      // repair. A file that is there and cannot be read — a mode changed
      // after the capture, an I/O fault — may never have moved, and sending
      // the operator to re-capture it spends a review round on the wrong
      // cause. Same rule as `fetch-pr`'s previous-report read.
      // 原因によって修復方法が変わる。取得コマンドはどれも通常ファイルを書くので、パスが今は
      // *存在しない*か、ファイルとしてまったく読めないものになっているなら、ファイルが削除
      // または置き換えられた — 識別情報が捕まえるべき変更であり、修復は取り直しである。
      // ファイルはあるが読めない場合 — 取得後にモードが変わった、I/O 障害 — は移動していない
      // かもしれず、運用者に取り直しを指示すると、誤った原因にレビューの 1 ラウンドを費やす
      // ことになる。`fetch-pr` が前回のレポートを読むときと同じ規則。
      const replaced = (how: string): string =>
        `the diff file at ${at} ${how}, so the plan\u2019s chunk ranges ` +
        'could not be verified against it — re-capture the diff and re-plan';
      const code = (err as NodeJS.ErrnoException | null)?.code;
      // Nothing at the path: the name is missing (ENOENT), or a component
      // above it is a regular file — ENOTDIR here, ENOENT on Windows, and the
      // same fact: no file can be there.
      // パスに何もない: 名前がない（ENOENT）、または上位の要素が通常ファイルである — ここでは
      // ENOTDIR、Windows では ENOENT だが同じ事実で、そこにファイルは存在し得ない。
      if (code === 'ENOENT' || code === 'ENOTDIR') return replaced('is gone');
      // Something at the path that is not a file to read: a directory, a
      // symlink loop, a socket where the platform reports one this way.
      // パスに読めるファイルでない何かがある: ディレクトリ、シンボリックリンクのループ、
      // プラットフォームがこの形で報告するソケットなど。
      if (code === 'EISDIR' || code === 'ENXIO' || code === 'ELOOP') {
        return replaced('is no longer a regular file');
      }
      return (
        `the diff file at ${at} could not be read ` +
        `(${typeof code === 'string' ? code : 'read failed'}) when the ` +
        'selection identity was checked, so the plan\u2019s chunk ranges ' +
        'could not be verified against it — the file may not have moved: ' +
        'repair the read and check again before re-capturing'
      );
    }
    return selectionDrift(identity, diffText, plan.chunks);
  } catch {
    // Not a read failure, and not to be reported as one: the check itself
    // gave out. No plan is known to reach this — the boundary validation in
    // `selectionDrift` stops the inputs that used to — and it stays so that
    // one that does is a sentence, not a throw.
    // 読み取りの失敗ではなく、そう報告してもいけない: 検査そのものが力尽きた。ここに到達する
    // 計画は知られていない — 以前到達していた入力は `selectionDrift` の境界検証が止めている —
    // が、到達するものがあっても例外ではなく文になるよう、この処理を残している。
    return (
      'the plan\u2019s selection identity could not be checked against ' +
      `the diff file at ${at} — re-plan`
    );
  }
}

/**
 * How far apart the shard keys of ONE findings digest may be written.
 *
 * The round builder writes a digest's records in one pass, so they land within
 * milliseconds; a previous list's records are a round apart at minimum. Wide
 * enough to keep a slow write together, far narrower than the gap it must
 * separate.
 *
 * 日本語
 * *1 つの*指摘ダイジェスト（findings digest）のシャードキーが、どれだけ離れて書かれ得るか。
 *
 * ラウンドのビルダーはダイジェストの記録を 1 回で書くので、数ミリ秒以内に収まる。前のリストの
 * 記録とは最低でも 1 ラウンド離れている。遅い書き込みもひとまとまりにできる程度に広く、
 * 区別すべき間隔よりはるかに狭い。
 */
const DIGEST_WINDOW_MS = 5000;

/** `chunk 13 of 25` — written into the prompt by `agent-prompt`, in code. （`chunk 13 of 25` の形。`agent-prompt` がコードでプロンプトに書き込む。） */
export const CHUNK_RE = /\bchunk\s+(\d+)\s+of\s+\d+\b/i;

/** The chunk this agent owns, when it was launched to own one. （このエージェントが担当するチャンク。担当として起動された場合のみ。） */
export function assignedChunk(rec: AgentRecord): number | null {
  const m = CHUNK_RE.exec(rec.launchPrompt);
  return m ? Number(m[1]) : null;
}

/**
 * The diff lines this launch prompt points its agent at, 1-based and inclusive.
 *
 * Every prompt the CLI builds spells its reads out literally —
 * `read_file(file_path="…", offset=0, limit=386)` — one of them for a chunk agent,
 * one per chunk for a whole-diff agent. So the lines an agent was pointed at are
 * recoverable from the harness's own copy of its launch prompt, in either
 * topology, without the agent having to claim anything afterwards.
 *
 * 日本語
 * この起動プロンプトがエージェントに指し示す差分の行（1 始まり・両端を含む）。
 *
 * CLI が作るどのプロンプトも、読み取りを文字どおり書き出す —
 * `read_file(file_path="…", offset=0, limit=386)` — チャンクエージェントには 1 つ、差分全体の
 * エージェントにはチャンクごとに 1 つ。だからエージェントが指し示された行は、どちらの構成でも、
 * エージェントに後から何かを申告させることなく、ハーネス自身が持つ起動プロンプトの写しから
 * 復元できる。
 * 【補足】offset は 0 始まりなので、行範囲は [offset + 1, offset + limit] になる。
 */
export function pointedAt(
  prompt: string,
  plan: { chunks: Array<{ id: number; startLine: number; endLine: number }> },
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  const re = /offset\s*[=:]\s*(\d+)\s*,\s*limit\s*[=:]\s*(\d+)/gi;
  for (const m of prompt.matchAll(re)) {
    const offset = Number(m[1]);
    const limit = Number(m[2]);
    if (limit > 0) out.push([offset + 1, offset + limit]);
  }
  if (out.length > 0) return out;

  // A prompt that names a chunk but spells out no read is not one this CLI built —
  // and its territory is still unambiguous. Resolve it through the plan rather
  // than discard it: reporting a chunk unread because the prompt that assigned it
  // was hand-written would send the reader after the wrong defect.
  // チャンクを名指しするが読み取りを書き出していないプロンプトは、この CLI が作ったもの
  // ではない — それでも担当範囲は明確である。捨てずに計画を通して解決する。割り当てた
  // プロンプトが手書きだったという理由でチャンクを未読と報告すると、読み手に誤った欠陥を
  // 追わせてしまう。
  const m = CHUNK_RE.exec(prompt);
  if (m) {
    const c = plan.chunks.find((c) => c.id === Number(m[1]));
    if (c) return [[c.startLine, c.endLine]];
  }
  return [];
}

/**
 * Coalesce adjacent and overlapping ranges before asking whether one contains a chunk.
 *
 * Without this, an agent that **paged** its chunk — which the prompt tells it to do
 * when a read comes back `isTruncated` — got no credit for it: reads of 1-200 and
 * 201-400 are two ranges, and no single one of them contains a chunk spanning
 * 1-400. The check would have contradicted the instruction the same review had just
 * given, on exactly the oversized chunks where paging is not optional.
 *
 * 日本語
 * ある範囲がチャンクを含むかを問う前に、隣接・重複する範囲をまとめる。
 *
 * これがないと、チャンクを**ページ送り**して読んだエージェント — 読み取りが `isTruncated` で
 * 返ってきたらそうするようプロンプトが指示している — が認められなかった。1-200 と 201-400 の
 * 読み取りは 2 つの範囲で、どちらも単独では 1-400 にまたがるチャンクを含まない。検査は、
 * 同じレビューが出したばかりの指示と、まさにページ送りが必須のサイズ超過チャンクで矛盾して
 * いたことになる。
 */
function merge(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length < 2) return ranges;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  // Start with a COPY of the first tuple, and push copies. `sorted` shares its
  // element references with the caller's array — which includes `rec.diffReads` —
  // so writing `last[1] = …` below would mutate a tuple the record owns. Harmless
  // today (the record is not read again after this), but a pure function here is
  // one fewer latent foot-gun for the next caller.
  // 最初のタプルの*コピー*から始め、コピーを追加する。`sorted` は呼び出し側の配列（`rec.diffReads`
  // を含む）と要素の参照を共有しているので、下で `last[1] = …` と書くと記録が所有するタプルを
  // 書き換えてしまう。現状は無害（この後その記録は読まれない）だが、ここを純粋関数にして
  // おけば次の呼び出し側にとっての潜在的な落とし穴が 1 つ減る。
  // 【補足】JavaScript の配列やタプルは参照型（Java のオブジェクトと同じ）なので、`[...x]` で浅いコピーを作る。
  const out: Array<[number, number]> = [[...sorted[0]]];
  for (const [s, e] of sorted.slice(1)) {
    const last = out[out.length - 1];
    // `s <= last[1] + 1` — abutting counts. Lines 1-200 then 201-400 is one walk of
    // 1-400, not two walks with a hole between them.
    // `s <= last[1] + 1` — 接しているものも結合する。1-200 の後に 201-400 なら、間に穴のある
    // 2 回の走査ではなく 1-400 の 1 回の走査である。
    if (s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** The exact rebuild flags for one required agent — operator-facing (stderr). （必須エージェント 1 体を作り直すためのフラグそのもの。運用者向け（stderr）。） */
function selectorOf(req: RequiredAgent): string {
  if (req.role === 'chunk') return `--chunk ${req.chunk}`;
  // The file path is copy-pasted into a shell like the plan path is — a heavy
  // file under a space-bearing directory would split the selector unquoted.
  // ファイルパスは計画のパスと同様にシェルへコピー＆ペーストされる — 空白を含むディレクトリ
  // 配下の重いファイルだと、引用しなければセレクターが分割されてしまう。
  return req.file
    ? `--role ${req.role} --file ${shellQuotePath(req.file)}`
    : `--role ${req.role}`;
}

/** A required agent, named the way a reader has to act on it. （必須エージェントを、読み手が対処に使える形で名指ししたもの。） */
function roleLabel(req: RequiredAgent): string {
  if (req.role === 'chunk') return `chunk ${req.chunk}`;
  const base = BRIEFS[req.role].label;
  return req.file ? `${base} — ${req.file}` : base;
}

/**
 * The same requirement, named for the PR author — or undefined when the
 * internal label already is that register. A chunk requirement stays `chunk N`
 * here on purpose: the body renderer translates chunk ids collectively
 * (`describeChunkGap`), and a public subject would hide the id from that
 * partition. The invariant agents' file rides `on`, not ` — `: in the posted
 * sentence an em-dash reads as the subject/reason boundary.
 *
 * 日本語
 * 同じ要件を PR の作者向けに名指ししたもの。内部のラベルがすでにその言い回しなら undefined。
 * チャンクの要件はここでは意図的に `chunk N` のまま: 本文表示側がチャンク ID をまとめて訳す
 * （`describeChunkGap`）ので、公開用の subject にするとその区分から ID が隠れてしまう。不変条件
 * エージェントのファイルは ` — ` ではなく `on` で付ける。投稿される文では em ダッシュが subject と
 * reason の境界として読まれるからである。
 */
function publicRoleLabel(req: RequiredAgent): string | undefined {
  if (req.role === 'chunk') return undefined;
  const base = BRIEFS[req.role].publicLabel;
  return req.file ? `${base} on ${req.file}` : base;
}

/** `publicRoleLabel`, for the Chinese half of a bilingual body. （2 言語の本文の中国語部分向けの `publicRoleLabel`。） */
function publicRoleLabelZh(req: RequiredAgent): string | undefined {
  if (req.role === 'chunk') return undefined;
  const base = BRIEFS[req.role].publicLabelZh;
  return req.file ? `${base}（${req.file}）` : base;
}

/**
 * Something a reader can act on. `agentName` is the launched subagent type,
 * so it is uniformly uninformative here but not a fixed string: `review-agent`
 * on runs since the review skill switched types, `general-purpose` on records
 * written before it. Do not match on either value — the identity line below is
 * what names an agent.
 *
 * 日本語
 * 読み手が対処に使えるもの。`agentName` は起動したサブエージェントの種類なので、ここでは一様に
 * 情報がないが、固定文字列でもない: レビュースキルが種類を切り替えて以降の実行では
 * `review-agent`、それ以前に書かれた記録では `general-purpose`。どちらの値でも照合しないこと —
 * エージェントを名指しするのは下の識別行である。
 */
function label(rec: AgentRecord, chunk: number | null): string {
  if (chunk !== null) return `chunk ${chunk}`;
  // The identity line names the agent wherever it sits: launchers prepend
  // context lines, and a first-line-only read has labelled twelve finders
  // with one shared PR-summary sentence — every disclosure then rendered
  // the same truncated PR quote instead of a name a reader can act on. The
  // parser is shared with cost-ledger's row labels, so the round and
  // owned-file suffixes survive here too — two reverse-audit rounds must
  // not fold into one indistinguishable disclosure line.
  // 識別行は、どこにあってもエージェントを名指しする: 起動側は文脈の行を先頭に付けるので、
  // 1 行目だけを読むと 12 体の発見役（finder）が共通の PR 要約文 1 つでラベル付けされ、どの
  // 開示も名前ではなく同じ切り詰められた PR の引用を表示していた。解析器は cost-ledger の
  // 行ラベルと共有なので、ラウンドや担当ファイルの接尾辞もここで残る — 2 つの逆監査ラウンドが
  // 区別できない 1 つの開示行にまとまってはならない。
  const identity = labelFromLaunchPrompt(rec.launchPrompt);
  if (identity !== null) return identity;
  const first = rec.launchPrompt.split('\n')[0]?.trim() ?? '';
  if (first) return first.replace(/\s+/g, ' ');
  return rec.agentName || rec.agentId;
}

/**
 * The three outcome sets do not partition the plan.
 *
 * Its own class because the callers' rule is that different failures do not
 * wear each other's message: this one is a defect in this file, and an
 * operator told "the plan could not be used" goes off to re-capture a diff
 * that was never the problem.
 *
 * 日本語
 * 3 つの結果集合が計画を分割（partition）していない。
 *
 * 独自のクラスにしているのは、呼び出し側の規則として、異なる失敗に互いのメッセージを使わせ
 * ないためである。これはこのファイルの欠陥であり、「計画を使えなかった」と告げられた運用者は、
 * 問題でもなかった差分を取り直しに行ってしまう。
 * 【補足】`extends Error {}` だけの空クラスで、`instanceof ChunkPartitionError` で種類を判別できる。
 */
export class ChunkPartitionError extends Error {}

/**
 * Every planned chunk has exactly one outcome, and no outcome names a chunk
 * the plan does not carry.
 *
 * Holds by construction today — `covered` is filled from `plan.chunks`,
 * `uncoverable` is subtracted from it, and `missing` is what is left — so
 * this guards the construction against its next edit rather than against any
 * input. It exists because the coverage summary's denominator used to be the
 * SUM of these three sets, which made "17 of 17 chunks reviewed"
 * self-consistent whatever the sets did: a ratio that cannot disagree with
 * itself cannot report a fault. The denominator now reads the plan, and a
 * denominator read from somewhere else is only right while this holds.
 *
 * 日本語
 * 計画上のすべてのチャンクがちょうど 1 つの結果を持ち、計画にないチャンクを名指しする結果はない。
 *
 * 現状は構造上成り立つ — `covered` は `plan.chunks` から埋め、`uncoverable` はそこから引き、
 * `missing` は残り — ので、これは入力に対してではなく、次の編集に対して構造を守る。これが
 * あるのは、網羅の要約の分母がかつてこの 3 集合の*和*だったからで、そのせいで「17 チャンク中
 * 17 をレビュー」は集合がどうなっても自己整合していた。自分自身と食い違えない比率は、不具合を
 * 報告できない。現在の分母は計画から読み、別の場所から読んだ分母はこれが成り立つ間だけ正しい。
 */
export function assertChunkPartition(
  planned: readonly number[],
  outcomes: {
    covered: readonly number[];
    missing: readonly number[];
    uncoverable: readonly number[];
  },
): void {
  const plannedIds = new Set(planned);
  const seen = new Map<number, string>();
  for (const [outcome, ids] of Object.entries(outcomes)) {
    for (const id of ids) {
      if (!plannedIds.has(id)) {
        throw new ChunkPartitionError(
          `chunk ${id} is ${outcome} but the plan does not carry it`,
        );
      }
      const earlier = seen.get(id);
      if (earlier !== undefined) {
        throw new ChunkPartitionError(
          earlier === outcome
            ? `chunk ${id} is listed twice as ${outcome}`
            : `chunk ${id} is both ${earlier} and ${outcome}`,
        );
      }
      seen.set(id, outcome);
    }
  }
  for (const id of planned) {
    if (!seen.has(id)) {
      throw new ChunkPartitionError(`chunk ${id} has no outcome`);
    }
  }
}

/**
 * What the agents of this run actually did, as the harness recorded it.
 *
 * Nothing here is supplied by the caller except the plan path. The transcripts
 * are found from the environment the CLI exported; their contents are the
 * harness's, written at launch and flushed per event.
 *
 * Transcripts older than the plan are ignored. The transcript directory is scoped
 * to the session, not the review, and nothing prunes it — so a second `/review`
 * in one session would otherwise be satisfied by the first one's agents. The diff
 * path is stable across runs, which makes that collision silent.
 *
 * 日本語
 * この実行のエージェントが実際に何をしたか（ハーネスの記録による）。
 *
 * 呼び出し側が供給するのは計画のパスだけである。トランスクリプトは CLI がエクスポートした
 * 環境から見つけ、その内容はハーネスが起動時に書き、イベントごとにフラッシュしたものである。
 *
 * 計画より古いトランスクリプトは無視する。トランスクリプトのディレクトリはレビューではなく
 * セッション単位で、何も削除しない — そうしないと、同じセッションでの 2 回目の `/review` が
 * 1 回目のエージェントで満たされてしまう。差分のパスは実行をまたいで同じなので、その衝突は
 * 黙って起きる。
 * 【補足】大まかな流れ: (1) 計画とトランスクリプト・プロンプト記録を読む、(2) チャンクごとに
 * 「指し示された行」と「差分を開いた」記録を突き合わせて covered/missing/uncoverable を決める、
 * (3) ロスター（必須エージェント）と照合して未起動・ブリーフ未読を見つける、(4) 開示エントリを
 * 組み立てて CoverageFromTranscripts を返す。
 */
export function coverageFromTranscripts(
  planPath: string,
  env: NodeJS.ProcessEnv = process.env,
): CoverageFromTranscripts {
  const { plan, mtimeMs } = readPlan(planPath);
  // The RUN's transcripts, not the session's: a resumed run (`--resume`)
  // continues in a new session, and the interrupted attempt's evidence lives
  // under the session id the run ledger recorded. Same fence (the plan's
  // mtime), which a resume deliberately leaves untouched.
  // `currentDirOptional`: a resumed continuation that recovered everything and
  // launched nothing has no current-session dir yet (the harness creates it on
  // the first launch), and this gate must read the prior attempt's evidence
  // rather than refusing as broken infrastructure. Only ENOENT is absorbed.
  // セッションではなく*実行*のトランスクリプトを読む: 再開した実行（`--resume`）は新しい
  // セッションで続き、中断した試行の証拠は実行台帳が記録したセッション ID の下にある。区切りは
  // 同じ（計画の mtime）で、再開はそれを意図的に変えない。
  // `currentDirOptional`: すべてを回復して何も起動しなかった再開後の続行には、まだ現在の
  // セッションのディレクトリがない（ハーネスは最初の起動で作る）。このゲートは基盤が壊れて
  // いるとして拒否するのではなく、以前の試行の証拠を読まなければならない。吸収するのは
  // ENOENT だけ。
  const allRecords = readRunTranscripts(
    planPath,
    mtimeMs,
    env,
    plan.diffPathAbsolute,
    { currentDirOptional: true },
  );
  const records = liveRecords(allRecords);
  const built = readRecordedPrompts(planPath);

  const blindAgents: string[] = [];
  const idleAgents: string[] = [];
  const unopenedAgents: string[] = [];
  const rewrittenPrompts: string[] = [];
  const unplannedDeclared = new Set<number>();
  const driftedLaunches: string[] = [];
  // Used by the verbatim-drift rescue in both the chunk loop and the roster
  // walk, and by the roster's matching seed below.
  // チャンクのループとロスターの走査の両方にある「完全一致からのずれの救済」と、下の
  // ロスター照合の初期値で使う。
  const openedBriefOf = (rec: AgentRecord, key: string): boolean =>
    openedBrief(rec, planPath, key);
  const disclosures: CoverageFromTranscripts['disclosures'] = [];
  // The one source for both registers: the structural entry feeds the posted
  // body (compose-review), and the returned prose feeds the stderr arrays —
  // maintained as a pair, an edit to one and not the other would silently
  // diverge what the operator reads from what the author was told. `pub`
  // carries the body-register variants; the returned prose always keeps the
  // internal subject and reason, because stderr is where the codename and the
  // path are the things a reader acts on.
  // 両方の言い回しの唯一の出所: 構造化エントリは投稿本文（compose-review）に、返す散文は
  // stderr の配列に使う — 対で管理しないと、片方だけの編集で運用者が読むものと作者が告げられる
  // ものが黙って食い違う。`pub` は本文用の言い回しを運ぶ。返す散文は常に内部の subject と
  // reason を保つ。stderr ではコード名とパスこそ読み手が対処に使うものだからである。
  const disclose = (
    subject: string,
    reason: string,
    pub?: {
      subject?: string;
      reason?: string;
      subjectZh?: string;
      reasonZh?: string;
    },
  ): string => {
    disclosures.push({
      subject,
      reason,
      publicSubject: pub?.subject,
      publicReason: pub?.reason,
      subjectZh: pub?.subjectZh,
      reasonZh: pub?.reasonZh,
    });
    return `${subject} — ${reason}`;
  };
  const covered = new Set<number>();
  const uncoverable = new Set<number>();

  // Hoisted from the roster section below: when NO role was briefed at all, the
  // roster collapses to one line covering the whole run, and repeating "none was
  // built" once per chunk transcript would put N more copies of the same fact
  // into the posted body, right next to the line that already states it.
  // The roster reads the effort from the plan itself (`plan.effort`, written by
  // the capturing command), so this recomputation — and `compose-review`'s, which
  // calls the same helper with no effort argument — agree with `check-coverage`
  // on a medium run automatically. No effort is threaded through here.
  // 下のロスターの節から前に出したもの: どの役割にもブリーフが作られていない場合、ロスターは
  // 実行全体を覆う 1 行にまとまる。チャンクのトランスクリプトごとに「何も作られていない」を
  // 繰り返すと、すでにそれを述べている行のすぐ隣に、同じ事実の写しを N 個も投稿本文に入れる
  // ことになる。ロスターは努力度（effort）を計画自身（取得コマンドが書いた `plan.effort`）から
  // 読むので、この再計算 — および努力度の引数なしで同じヘルパーを呼ぶ `compose-review` の
  // 再計算 — は、medium の実行で自動的に `check-coverage` と一致する。ここでは努力度を受け渡さない。
  const rosterForRun = requiredAgents(plan as unknown as RosterPlan);
  // ONE predicate for "was this prompt built", everywhere. A partial write can
  // leave a zero-byte record, and the Step 4/5 classifier already reads that as
  // not-built — a `Map.has()` here would read the same file as built, so an
  // all-empty record dir would dodge the single collapsed diagnosis and surface
  // as a pile of false built-but-not-launched failures instead.
  // 「このプロンプトは作られたか」の述語は、どこでも*ただ 1 つ*。部分的な書き込みは 0 バイトの
  // 記録を残し得て、Step 4/5 の分類器はすでにそれを「作られていない」と読む — ここで `Map.has()`
  // を使うと同じファイルを「作られた」と読むので、記録ディレクトリが全部空のとき、まとめた
  // 1 つの診断を避けて、偽の「作ったが起動していない」失敗の山として表に出てしまう。
  const builtOf = (key: string): string | undefined => {
    const b = built.get(key);
    return b !== undefined && b.trim() !== '' ? b : undefined;
  };
  const nothingBuiltAtAll =
    rosterForRun.length > 1 && rosterForRun.every((r) => !builtOf(r.key));

  // A failed attempt superseded by a compliant one must stop counting, or the
  // report can never converge: the relaunch its own FIX line prescribes adds a
  // SECOND transcript, the first stays in idle/blind/unopened/rewritten, `ok`
  // stays false, and the same FIX prints forever. A record's failure flags are
  // suppressed when ANOTHER record satisfies the same target — same chunk served
  // by a verbatim launch that opened the diff, or same built prompt delivered
  // verbatim to an agent that opened its brief.
  // `only` narrows WHICH records may supersede. Left open (the default) for
  // the gap and uncoverable walks, where any qualifying record is a genuine
  // repair whichever attempt ran it; narrowed to the current session for the
  // recovery COUNT — see `supersededByCurrent`.
  // 規則に沿った試行に置き換えられた失敗した試行は数えるのをやめなければ、レポートは決して
  // 収束しない: 自身の FIX 行が指示する再起動は 2 つ目のトランスクリプトを*追加*し、1 つ目は
  // idle/blind/unopened/rewritten に残り、`ok` は false のままで、同じ FIX が永遠に出力される。
  // 記録の失敗フラグは、*別の*記録が同じ対象を満たすとき抑止する — 同じチャンクを、差分を
  // 開いた完全一致の起動が担った場合や、同じ作成済みプロンプトがそのまま届いたエージェントが
  // ブリーフを開いた場合である。
  // `only` はどの記録が置き換えられるかを絞る。欠落と到達不能の走査では開いたまま（既定）に
  // する。そこではどの試行が実行したものでも、条件を満たす記録は本物の修復だからである。
  // 回復の*件数*では現在のセッションに絞る — `supersededByCurrent` を参照。
  const chunkSatisfied = (
    c: number,
    self: AgentRecord,
    only: (r: AgentRecord) => boolean = () => true,
  ): boolean => {
    const b = builtOf(`chunk-${c}`);
    if (b === undefined) return false;
    return records.some(
      (r) =>
        r !== self &&
        only(r) &&
        // A superseding record must have RETURNED. Current-session records
        // with empty finalText stay in `records` for the idle checks, and
        // without this a verbatim relaunch that read the diff once and died
        // mid-flight (a) suppressed an honest `Uncoverable:` declaration and
        // earned the chunk off the told-range presumption, (b) let two
        // honest declarations of one chunk annihilate into `missingChunks`,
        // and (c) silenced a prior attempt's `Budget gap:` disclosure as a
        // "genuine repair" — three symptoms of the one missing requirement
        // `certifies()` and `liveRecords()` already impose.
        // 置き換える記録は*返答済み*でなければならない。finalText が空の現在セッションの記録は
        // idle 検査のために `records` に残っており、これがないと、差分を 1 回読んで途中で死んだ
        // 完全一致の再起動が (a) 正直な `Uncoverable:` 宣言を抑止し、指示された範囲の推定で
        // チャンクを獲得し、(b) 同じチャンクに対する 2 つの正直な宣言を打ち消し合わせて
        // `missingChunks` に入れ、(c) 以前の試行の `Budget gap:` 開示を「本物の修復」として
        // 黙らせていた — `certifies()` と `liveRecords()` がすでに課している 1 つの要件が欠けた
        // ことによる 3 つの症状である。
        r.returned &&
        assignedChunk(r) === c &&
        wasDeliveredVerbatim(r.launchPrompt, b) &&
        r.diffToolCalls > 0,
    );
  };
  // 【補足】チャンク以外（観点エージェント等）の記録について、同じ作成済みプロンプトが
  // そのまま届いた別の返答済みエージェントがブリーフを開いていれば「置き換え済み」とみなす。
  const keySatisfied = (
    rec: AgentRecord,
    only: (r: AgentRecord) => boolean = () => true,
  ): boolean => {
    for (const key of built.keys()) {
      const b = builtOf(key);
      if (b === undefined) continue;
      if (!wasDeliveredVerbatim(rec.launchPrompt, b)) continue;
      if (
        records.some(
          (r) =>
            r !== rec &&
            only(r) &&
            // Same return requirement as the chunk branch above.
            // 上のチャンク分岐と同じ「返答済み」の要件。
            r.returned &&
            wasDeliveredVerbatim(r.launchPrompt, b) &&
            openedBrief(r, planPath, key),
        )
      ) {
        return true;
      }
    }
    return false;
  };
  const superseded = (rec: AgentRecord, chunk: number | null): boolean =>
    chunk !== null ? chunkSatisfied(chunk, rec) : keySatisfied(rec);
  /**
   * Was this prior-session record's obligation redone in THIS session?
   *
   * The recovery count answers "what work did this run reuse", so only a
   * current-session relaunch supersedes: two prior records that both clear the
   * bar — a whiff-relaunch inside the interrupted attempt, say — otherwise
   * supersede EACH OTHER and both vanish from the count, while coverage still
   * credits their chunk. The continuity note would then under-report work the
   * same report simultaneously counts as reviewed, which on a single-chunk
   * plan means the recovered work appears nowhere at all.
   *
   * 日本語
   * 以前のセッションのこの記録が負っていた責務は、*この*セッションでやり直されたか。
   *
   * 回復件数は「この実行が何の作業を再利用したか」に答えるので、置き換えられるのは現在の
   * セッションでの再起動だけである。そうしないと、基準を満たす以前の記録 2 つ — 中断した
   * 試行の中での空振り後の再起動など — が*互いに*置き換え合って両方とも件数から消え、
   * 一方で網羅はそのチャンクを認め続ける。そうなると継続性の注記は、同じレポートがレビュー
   * 済みと数えている作業を過少報告し、チャンクが 1 つの計画では回復した作業がどこにも
   * 現れなくなる。
   */
  const supersededByCurrent = (
    rec: AgentRecord,
    chunk: number | null,
  ): boolean => {
    const current = (r: AgentRecord): boolean => r.fromPriorSession !== true;
    return chunk !== null
      ? chunkSatisfied(chunk, rec, current)
      : keySatisfied(rec, current);
  };

  // Parsed once per record: the gap scan also feeds the supersession check
  // below, and the parse is not free on a long return.
  // 記録ごとに 1 回だけ解析する（メモ化）: 欠落の走査は下の置き換え判定にも使われ、長い返答
  // では解析のコストも無視できない。
  const gapsMemo = new Map<AgentRecord, string[]>();
  const gapsOf = (rec: AgentRecord): string[] => {
    let g = gapsMemo.get(rec);
    if (g === undefined) {
      g = budgetGapDisclosures(rec.finalText);
      gapsMemo.set(rec, g);
    }
    return g;
  };
  // A record's gaps are silenced only by a GAP-FREE superseding record — a
  // genuine repair. Two relaunches that both hit the ceiling and both
  // disclose would otherwise supersede each other and drop every gap.
  // 記録の欠落開示を黙らせるのは、*欠落のない*置き換え記録 — 本物の修復 — だけ。そうしないと、
  // どちらも上限に達してどちらも開示した 2 つの再起動が互いを置き換え、すべての欠落が消える。
  const gapsSuperseded = (rec: AgentRecord, chunk: number | null): boolean => {
    if (chunk !== null) {
      const b = builtOf(`chunk-${chunk}`);
      if (b === undefined) return false;
      return records.some(
        (r) =>
          r !== rec &&
          // Returned, like every superseding record: an empty return has no
          // gaps BECAUSE it has nothing at all, and reading that as a
          // gap-free repair silences the disclosure it never addressed.
          // 他の置き換え記録と同じく返答済みであること: 空の返答は何も持たない*から*欠落も
          // ない。それを欠落のない修復と読むと、対処していない開示を黙らせてしまう。
          r.returned &&
          assignedChunk(r) === chunk &&
          wasDeliveredVerbatim(r.launchPrompt, b) &&
          r.diffToolCalls > 0 &&
          gapsOf(r).length === 0,
      );
    }
    // A whole-diff record: same shape as `keySatisfied`, plus the gap-free
    // requirement on the record that would do the superseding.
    // 差分全体の記録: `keySatisfied` と同じ形に、置き換える側の記録に欠落がないという要件を加える。
    for (const key of built.keys()) {
      const b = builtOf(key);
      if (b === undefined) continue;
      if (!wasDeliveredVerbatim(rec.launchPrompt, b)) continue;
      if (
        records.some(
          (r) =>
            r !== rec &&
            r.returned &&
            wasDeliveredVerbatim(r.launchPrompt, b) &&
            openedBrief(r, planPath, key) &&
            gapsOf(r).length === 0,
        )
      ) {
        return true;
      }
    }
    return false;
  };

  // Budget-gap disclosures (`Budget gap: <the check>` lines, the format the
  // tool-budget brief mandates and `budgetGapDisclosures` parses). Collected
  // inside the walk below so every guard the `Uncoverable:` claim earns
  // applies here for the same reason: the brief hands each agent the literal
  // template, so a zero-tool-call or blind agent that copied it back must
  // not be credited with a disclosed gap — that is the whiff wearing a
  // costume. Detection is deterministic here; the RULING (which gaps cap
  // Approve) stays with the orchestrator, like whiffs. Not part of `ok`: a
  // disclosed gap is the budget working, and failing the gate on it would
  // teach agents not to disclose.
  // 予算欠落の開示（`Budget gap: <検査>` 行。ツール予算のブリーフが義務付け、
  // `budgetGapDisclosures` が解析する形式）。下の走査の中で集めるので、`Uncoverable:` の主張が
  // 受けるすべてのガードが同じ理由でここにも適用される: ブリーフは各エージェントに定型文を
  // そのまま渡すので、ツール呼び出し 0 回や差分を渡されていないエージェントがそれを写して
  // 返しても、開示された欠落として認めてはならない — それは仮装した空振りである。検出は
  // ここで決定的に行い、*判定*（どの欠落が Approve に上限をかけるか）は空振りと同様に
  // オーケストレーターに任せる。`ok` には含めない: 欠落の開示は予算が機能している証拠で、
  // それでゲートを失敗させるとエージェントに開示しないことを教えてしまう。
  const budgetGaps: Array<{ agent: string; gaps: string[] }> = [];

  for (const rec of records) {
    const chunk = assignedChunk(rec);
    const name = label(rec, chunk);

    // Could this agent have read the diff at all? The prompt is the harness's
    // record of what was asked of it. 23 of 23 real chunk agents were launched
    // without one, and every one of them then said the sentence its prompt had
    // handed it.
    // このエージェントはそもそも差分を読めたか。プロンプトは、エージェントに何を頼んだかの
    // ハーネスの記録である。実際のチャンクエージェント 23 体中 23 体が差分なしで起動され、
    // 全員がプロンプトに渡された文をそのまま述べた。
    const given = wasGivenTheDiff(rec, plan.diffPathAbsolute);
    if (chunk !== null && !given) {
      if (!superseded(rec, chunk)) blindAgents.push(name);
      continue; // Its silence proves nothing about the diff; the prompt failed. （沈黙は差分について何も証明しない。失敗したのはプロンプト）
    }

    // Did it work? Zero successful tool calls means it read nothing — whatever
    // its prose says. This is checked BEFORE the Uncoverable claim below, and the
    // order is load-bearing: `Uncoverable: chunk N` is a line the prompt hands the
    // agent, and an honest one requires having read the chunk to discover the line
    // is too long. A zero-tool-call agent that merely copied the template must not
    // be credited with a disclosed gap — that is the whiff wearing a costume.
    // 作業したか。成功したツール呼び出しが 0 回なら、文章で何と言おうと何も読んでいない。
    // これを下の Uncoverable の主張より*前*に検査し、その順序が重要である: `Uncoverable: chunk N`
    // はプロンプトがエージェントに渡す行で、正直な宣言には、チャンクを読んで行が長すぎると
    // 気づくことが必要である。定型文を写しただけのツール呼び出し 0 回のエージェントを、開示
    // された欠落として認めてはならない — それは仮装した空振りである。
    if (rec.successfulToolCalls === 0) {
      if (!superseded(rec, chunk)) idleAgents.push(name);
      continue;
    }

    // Not a diff reader, and not required to be. Two review agents legitimately
    // never open the diff — Build & Test runs the build, Issue Fidelity reads the
    // issue — and the session's transcript directory also holds agents this review
    // did not launch, including ones its own agents spawned. None of them owes the
    // diff anything; none of them may be credited with having read it either.
    // 差分を読む役ではなく、読む必要もない。正当に差分を開かないレビューエージェントが 2 つ
    // ある — Build & Test はビルドを実行し、Issue Fidelity は issue を読む — また、セッションの
    // トランスクリプトディレクトリには、このレビューが起動していないエージェント（このレビューの
    // エージェント自身が生成したものを含む）もある。どれも差分に対する義務はなく、読んだと
    // 認められることもない。
    if (!given) continue;

    // The prompt the CLI built for this chunk, against the prompt the harness
    // recorded the agent being launched with. Nothing else in the run can see the
    // difference: a paraphrase keeps the diff path, so every other check passes.
    // CLI がこのチャンクのために作ったプロンプトと、ハーネスが記録した実際の起動プロンプトを
    // 比べる。この実行の他の何もその違いを見られない: 言い換えでも差分のパスは残るので、
    // 他の検査はすべて通ってしまう。
    let rewrittenThisRecord = false;
    if (chunk !== null) {
      const b = builtOf(`chunk-${chunk}`);
      if (b === undefined) {
        // No internal command in this label: `compose-review` pushes it into the
        // posted body as-is, and the PR author cannot run `agent-prompt`. The
        // rebuild command rides the rewritten-launches remediation line, on stderr.
        // Suppressed when nothing was built at all — the collapsed roster line
        // already says so once, for the whole run.
        // このラベルには内部コマンドを含めない: `compose-review` はこれをそのまま投稿本文に入れ、
        // PR の作者は `agent-prompt` を実行できないからである。再ビルドのコマンドは stderr の
        // 「書き換えられた起動」の修復行に載せる。何も作られていない場合は抑止する — まとめた
        // ロスターの行が実行全体について 1 回それを述べている。
        rewrittenThisRecord = true;
        if (!nothingBuiltAtAll && !superseded(rec, chunk)) {
          rewrittenPrompts.push(
            disclose(
              name,
              'ran on a prompt the run wrote itself (none was built for this ' +
                'chunk), so the brief with its method and rules never reached it',
              {
                reasonZh:
                  '运行在这次 run 自行编写的 prompt 上（该 chunk 从未构建过 ' +
                  'prompt），承载方法与规则的 brief 从未到达该 agent',
              },
            ),
          );
        }
      } else if (!wasDeliveredVerbatim(rec.launchPrompt, b)) {
        // Drifted launch, payload proven: the agent opened this chunk's brief
        // and opened the diff. The brief carries the method and the rules —
        // the launch prompt only points at it — so this is a NOTE, not a
        // relaunch. Not pushed through `disclose()`: the posted body caps on
        // disclosures, and a delivery that demonstrably arrived caps nothing.
        // ずれた起動だが内容の到達は証明済み: エージェントはこのチャンクのブリーフを開き、差分も
        // 開いた。手法と規則はブリーフにあり、起動プロンプトはそれを指すだけなので、これは
        // 再起動ではなく NOTE。`disclose()` は通さない: 投稿本文は開示を理由に上限をかけるが、
        // 届いたことが示せる配達は何にも上限をかけない。
        if (openedBriefOf(rec, `chunk-${chunk}`) && rec.diffToolCalls > 0) {
          if (!superseded(rec, chunk)) {
            driftedLaunches.push(
              `${name} — launched with a near-verbatim prompt; its brief was ` +
                'opened and the diff was read, so the delivery stands',
            );
          }
        } else {
          rewrittenThisRecord = true;
          if (!superseded(rec, chunk)) {
            rewrittenPrompts.push(
              disclose(
                name,
                'launched with a prompt that is not the one the CLI built',
                { reasonZh: '启动时使用的 prompt 不是 CLI 构建的那一份' },
              ),
            );
          }
        }
      }
    }

    const told = pointedAt(rec.launchPrompt, plan);

    // Pointed at lines, and never opened the file they live in. It did work, so it
    // is not idle. It just did not do *this* work. Not reported for an agent
    // already flagged rewritten: the repairs contradict (rebuild the prompt vs.
    // relaunch the same one), the rebuild subsumes the relaunch, and an operator
    // handed both for one agent follows whichever came last.
    // 行を指し示されたのに、その行があるファイルを一度も開かなかった。作業はしたので idle では
    // ない。ただ*この*作業をしなかっただけである。すでに「書き換え」と判定したエージェントには
    // 報告しない: 修復内容が矛盾し（プロンプトの作り直し vs. 同じものの再起動）、作り直しは
    // 再起動を包含し、1 体について両方を渡された運用者は後に来た方に従ってしまう。
    if (told.length > 0 && rec.diffToolCalls === 0) {
      if (!rewrittenThisRecord && !superseded(rec, chunk)) {
        unopenedAgents.push(name);
      }
      continue;
    }

    // This record has passed every credit guard: it was given the diff, it
    // worked, and if it was pointed at lines it opened the file they live
    // in. Only now do its budget-gap lines count as disclosures.
    //
    // Disclosing costs NO coverage credit, on purpose — an earlier draft
    // narrowed a disclosing agent's credit to its ranged reads, and that
    // punished exactly the honest agent: `rangeOf` records only reads that
    // carry a positive `limit`, so a compliant offset-paged or whole-file
    // read left a discloser with zero credit and a hard gate failure,
    // while an agent that stopped WITHOUT disclosing kept its full `told`
    // credit. An asymmetry that only ever bites the discloser teaches
    // agents not to disclose. The `told` presumption is the same for every
    // agent; what a disclosed gap changes is the RULING (Step 3D), not the
    // arithmetic.
    //
    // Suppression is gap-aware: a superseding record silences this one's
    // gaps only if it has none itself — a relaunch that hits the same
    // ceiling and discloses again must not let two compliant records
    // mutually supersede every disclosure into silence.
    // この記録はすべての認定ガードを通過した: 差分を渡され、作業し、行を指し示されたなら
    // その行のあるファイルを開いた。ここで初めて、予算欠落の行を開示として数える。
    //
    // 開示しても網羅の認定は*一切*減らない（意図的）。以前の草案は開示したエージェントの認定を
    // 範囲指定の読み取りに絞ったが、それはまさに正直なエージェントを罰した: `rangeOf` は正の
    // `limit` を持つ読み取りしか記録しないので、規則どおりの offset によるページ送りやファイル
    // 全体の読み取りでは開示者の認定が 0 になってゲートが失敗し、一方で開示*せずに*止まった
    // エージェントは指示された範囲の認定をすべて保っていた。開示者だけが損をする非対称は、
    // エージェントに開示しないことを教える。指示された範囲の推定はどのエージェントにも同じで、
    // 開示された欠落が変えるのは計算ではなく*判定*（Step 3D）である。
    //
    // 抑止は欠落を考慮する: 置き換える記録がこの記録の欠落を黙らせるのは、それ自身に欠落が
    // ない場合だけ — 同じ上限に達して再び開示した再起動が、規則に沿った 2 つの記録で互いの
    // 開示をすべて黙らせてはならない。
    const gaps = gapsOf(rec);
    if (gaps.length > 0 && !gapsSuperseded(rec, chunk)) {
      budgetGaps.push({ agent: name, gaps });
    }

    // What it was told to read, plus what it demonstrably read. The second
    // term is what lets an agent handed the bare diff path with no
    // territory — a reverse-audit pass, a verifier — be credited for
    // exactly the lines it opened and for no others.
    // 読むよう指示された範囲と、実際に読んだことが示せる範囲。後者があるので、担当範囲なしで
    // 差分のパスだけを渡されたエージェント — 逆監査や検証役 — は、開いた行についてだけ、
    // ちょうどその分を認められる。
    const ranges = merge([...told, ...rec.diffReads]);
    if (ranges.length === 0) continue;

    if (chunk !== null && declaresOwnUncoverable(rec, chunk)) {
      // The same supersession guard the sibling flags carry. Without it a
      // stale declaration — a prior attempt's agent on a resumed run, or a
      // relaunched agent's first try — permanently deletes live coverage
      // below (`for (const id of uncoverable) covered.delete(id)` is
      // post-loop and order-independent), so no compliant relaunch can ever
      // clear it and the verdict caps on lines this run demonstrably read.
      //
      // Narrowed to records that do not THEMSELVES declare this chunk: a
      // returned declarer clears `chunkSatisfied`'s bar (verbatim launch,
      // diff read), so two honest declarations otherwise annihilate each
      // other — the chunk lands in `missingChunks`, whose remediation
      // relaunches an agent that re-declares, forever. `gapsSuperseded`
      // below excludes same-shape records for exactly this reason.
      //
      // And as a CHUNK only when this plan carries it. `chunk` is read out of
      // the launch prompt's text, so a record written against another
      // chunking of this diff — `chunk 9 of 12` on a plan that now has two —
      // declared an id nothing here plans, and admitting it reported a chunk
      // that does not exist as not reviewed: `uncoverableChunks: [9]` beside
      // `plannedChunks` 1 and 2. Same guard, other list — see
      // `unplannedDeclarations` for why it still fails the gate.
      // 兄弟のフラグと同じ置き換えガード。これがないと古い宣言 — 再開した実行での以前の試行の
      // エージェントや、再起動したエージェントの初回 — が下で現在の網羅を永久に消してしまい
      // （`for (const id of uncoverable) covered.delete(id)` はループ後に実行され順序に依存しない）、
      // 規則に沿った再起動でも消せず、この実行が実際に読んだ行を理由に判定に上限がかかる。
      //
      // 対象は、*自身も*このチャンクを宣言している記録以外に絞る: 返答済みの宣言者は
      // `chunkSatisfied` の基準（完全一致の起動、差分の読み取り）を満たすので、そうしないと
      // 2 つの正直な宣言が互いを打ち消す — チャンクは `missingChunks` に入り、その修復は再び
      // 宣言するエージェントを再起動し、それが永遠に続く。下の `gapsSuperseded` が同じ形の
      // 記録を除外しているのもまさにこの理由である。
      //
      // さらに*チャンクとして*扱うのは、この計画がそれを持つ場合だけ。`chunk` は起動プロンプトの
      // 文面から読むので、この差分の別のチャンク分割に対して書かれた記録 — 今は 2 チャンクの
      // 計画に対する `chunk 9 of 12` — は、ここで何も計画していない ID を宣言しており、それを
      // 認めると存在しないチャンクを未レビューと報告していた（`plannedChunks` 1 と 2 の横に
      // `uncoverableChunks: [9]`）。同じガードで別のリストへ — それでもゲートを失敗させる理由は
      // `unplannedDeclarations` を参照。
      if (
        !chunkSatisfied(chunk, rec, (r) => !declaresOwnUncoverable(r, chunk))
      ) {
        if (plan.chunks.some((c) => c.id === chunk)) uncoverable.add(chunk);
        else unplannedDeclared.add(chunk);
      }
      continue;
    }

    // 【補足】まとめた範囲のどれかがチャンク全体（startLine〜endLine）を含めば、そのチャンクを網羅済みとする。
    for (const c of plan.chunks) {
      if (ranges.some(([s, e]) => s <= c.startLine && e >= c.endLine)) {
        covered.add(c.id);
      }
    }
  }

  // A chunk somebody declared unreachable is a disclosed gap, not coverage — even
  // though a whole-diff agent's range formally spans it. Listing it as both would
  // be the report contradicting itself, which is the failure this whole file is a
  // response to.
  // 誰かが到達不能と宣言したチャンクは、差分全体のエージェントの範囲が形式上それにまたがって
  // いても、網羅ではなく開示された欠落である。両方に載せればレポートが自己矛盾し、それこそ
  // このファイル全体が対処しようとしている失敗である。
  for (const id of uncoverable) covered.delete(id);

  // Who *should* have been here. Every other check in this file asks a question of
  // an agent that ran; an agent that never ran leaves no transcript to ask, so an
  // omission is invisible precisely because it is an omission. Dogfooded, a real
  // PR review simply never launched Agent 0 — issue fidelity, on a review whose
  // whole job includes asking whether the PR fixes the thing it claims to — and
  // nothing in the run could tell. The roster is derived from the plan, which the
  // caller does not write, and matched against the prompts the CLI recorded itself
  // emitting.
  // ここに*いるべき*だったのは誰か。このファイルの他の検査はすべて実行されたエージェントに
  // 問いを投げる。実行されなかったエージェントは問うべきトランスクリプトを残さないので、
  // 欠落はまさに欠落であるがゆえに見えない。実運用で、ある実際の PR レビューは Agent 0 —
  // issue fidelity。そのレビューの仕事には PR が主張する問題を本当に修正しているかを問うことも
  // 含まれる — を単に起動せず、実行中の何もそれに気づけなかった。ロスターは呼び出し側が書かない
  // 計画から導出し、CLI が自ら出力したと記録したプロンプトと照合する。
  const missingRoles: string[] = [];
  // The exact rebuild selector for each missing brief, for stderr: a label like
  // `Test coverage matrix (whole-diff)` does not tell the operator to pass
  // `--role test-matrix`, and guessing wrong means a full-roster rerun.
  // 欠けた各ブリーフを作り直すセレクターそのもの（stderr 用）: `Test coverage matrix (whole-diff)`
  // のようなラベルでは運用者に `--role test-matrix` を渡せとは伝わらず、推測を誤るとロスター
  // 全体の再実行になる。
  const missingRoleSelectors: string[] = [];
  const unreadBriefs: string[] = [];
  const roster = rosterForRun;

  // A role with no recorded prompt says one thing only: the brief never reached an
  // agent. It does *not* say nobody reviewed the dimension — an orchestrator that
  // writes the launch itself gets an agent that runs, reads the diff and reports real
  // findings, having never seen the severity bar or the finding format the brief
  // carries. Dogfooded on #7012: this gate reported all twelve roles "never ran" on a
  // review that posted two Criticals with line numbers. Both readings are bad; they
  // are not the same bad, and they are not fixed the same way, so the text may not
  // pick the one it cannot prove.
  // プロンプトの記録がない役割が言えることは 1 つだけ: ブリーフがエージェントに届かなかった。
  // 誰もその観点をレビューしなかったとは*言えない* — 自分で起動文を書くオーケストレーターでも、
  // 実行されて差分を読み本物の指摘を報告するエージェントは得られる。ただし、そのエージェントは
  // ブリーフが持つ重大度の基準も指摘の形式も見ていない。#7012 での実運用では、行番号付きの
  // Critical を 2 件投稿したレビューに対し、このゲートは 12 の役割すべてを「実行されなかった」と
  // 報告した。どちらの読み方も悪いが、同じ悪さではなく、直し方も違うので、文面は証明できない
  // 方を選んではならない。
  const briefless = roster.filter((r) => !builtOf(r.key));

  // Every role briefless is one failure — the run did not use the prompt builder —
  // not N. Said once per dimension it becomes N lines that bury the single fact
  // explaining all of them, and those N lines are what a PR author reads as the
  // review: on #7012 the whole CHANGES_REQUESTED body was twelve of them, while the
  // findings that needed acting on sat inline, below the fold.
  // すべての役割にブリーフがないのは N 件ではなく 1 件の失敗 — 実行がプロンプトビルダーを使わな
  // かった — である。観点ごとに述べると、すべてを説明する 1 つの事実を埋もれさせる N 行になり、
  // PR の作者はその N 行をレビューとして読む: #7012 では CHANGES_REQUESTED の本文全体がその
  // 12 行で、対処が必要な指摘はインラインで、画面の下に隠れていた。
  const nobodyBuiltAnything =
    roster.length > 1 && briefless.length === roster.length;
  if (nobodyBuiltAnything) {
    // Phrased to read under the `Not reviewed: ` prefix `compose-review` renders it
    // with, which is where a PR author meets it.
    // `compose-review` が付ける `Not reviewed: ` 接頭辞の後に読める文面にしている。PR の作者が
    // これを目にするのはそこである。
    missingRoles.push(
      disclose(
        'every dimension',
        `none of the ${roster.length} required agents is on record as ` +
          `launched with a prompt this skill built, so this diff was ` +
          `reviewed, if at all, from prompts the run wrote for itself: no ` +
          `record shows the severity bar, the finding format or this ` +
          `project's own rules reaching an agent`,
        {
          subjectZh: '所有维度',
          reasonZh:
            `${roster.length} 个必需 agent 中没有任何一个有记录表明是用本 ` +
            `skill 构建的 prompt 启动的，这个 diff 即便被审查过，也是基于这次 ` +
            `run 自行编写的 prompt：没有记录表明严重级别标准、发现格式或本项目` +
            `自己的规则到达过任何 agent`,
        },
      ),
    );
  }

  // Injective: one transcript may satisfy ONE roster requirement. Without this,
  // pasting the whole roster output to a single agent yields one transcript that
  // verbatim-contains every block, matches every requirement independently, and
  // certifies an N-agent fan-out with one reader. And injective by MAXIMUM
  // matching, not greedy claim order: with T1 containing blocks A+B and T2
  // containing only A, a greedy pass claims T1 for A and reports B missing while
  // the valid assignment (T2→A, T1→B) exists — a compliant repair permanently
  // capped by transcript order. Kuhn's augmenting paths, seeded on the edges
  // where the transcript also opened the requirement's brief, then extended over
  // all verbatim edges.
  // 単射（injective）: 1 つのトランスクリプトが満たせるロスターの要件は*1 つ*。これがないと、
  // ロスターの出力全体を 1 体のエージェントに貼り付けると、すべてのブロックをそのまま含む
  // トランスクリプトが 1 つでき、すべての要件に独立に一致して、1 人の読み手で N 体のファン
  // アウトを認定してしまう。さらに貪欲な取得順ではなく*最大*マッチングで単射にする: T1 が
  // ブロック A+B を含み T2 が A だけを含む場合、貪欲法は T1 を A に割り当てて B を欠落と報告するが、
  // 有効な割り当て（T2→A、T1→B）が存在する — 規則に沿った修復が、トランスクリプトの順序のせいで
  // 永久に上限をかけられてしまう。Kuhn の増加路（augmenting path）法を使い、まずトランスクリプトが
  // 要件のブリーフも開いた辺で初期化し、その後すべての完全一致の辺へ広げる。
  // 【補足】二部グラフ（要件 × トランスクリプト）の最大マッチング。augment(i) は要件 i に
  // 割り当てられるトランスクリプトを探し、既に別の要件 j に使われていれば j を別の候補へ
  // 付け替えられるか再帰的に試す。
  const buildable = roster.filter((r) => builtOf(r.key) !== undefined);
  const candidatesOf = buildable.map((req) => {
    const b = builtOf(req.key) as string;
    return records.filter((r) => wasDeliveredVerbatim(r.launchPrompt, b));
  });
  const openedOfReq = buildable.map((req, i) =>
    candidatesOf[i].filter((r) => openedBriefOf(r, req.key)),
  );
  const matchedRec = new Map<AgentRecord, number>();
  const augment = (
    i: number,
    edges: AgentRecord[][],
    seen: Set<AgentRecord>,
  ): boolean => {
    for (const rec of edges[i]) {
      if (seen.has(rec)) continue;
      seen.add(rec);
      const j = matchedRec.get(rec);
      if (j === undefined || augment(j, edges, seen)) {
        matchedRec.set(rec, i);
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < buildable.length; i++) {
    augment(i, openedOfReq, new Set());
  }
  for (let i = 0; i < buildable.length; i++) {
    if (![...matchedRec.values()].includes(i)) {
      augment(i, candidatesOf, new Set());
    }
  }
  const assignment = new Map<number, AgentRecord>();
  for (const [rec, i] of matchedRec) assignment.set(i, rec);

  // Transcripts claimed by the drift rescue below — one role per transcript,
  // exactly like the verbatim matching, or a single curious agent that opened
  // every brief in the record dir would certify the whole roster.
  // 下のずれの救済が取得したトランスクリプト — 完全一致のマッチングと同じくトランスクリプト
  // 1 つにつき役割 1 つ。そうしないと、記録ディレクトリのすべてのブリーフを開いた好奇心旺盛な
  // エージェント 1 体がロスター全体を認定してしまう。
  const rescued = new Set<AgentRecord>();
  let buildableIdx = -1;
  // 【補足】ロスターの各要件について順に判定する: (1) プロンプトが作られていない → missingRoles、
  // (2) マッチングで割り当てがない → ずれの救済を試み、だめなら missingRoles、
  // (3) 割り当てられたトランスクリプトがブリーフを開いていない → unreadBriefs。
  for (const req of roster) {
    const b = builtOf(req.key);
    if (b === undefined) {
      if (!nobodyBuiltAnything) {
        missingRoles.push(
          disclose(
            roleLabel(req),
            'no record shows its brief reaching an agent, so this dimension ' +
              'was reviewed, if at all, from a prompt the run wrote for itself',
            {
              subject: publicRoleLabel(req),
              subjectZh: publicRoleLabelZh(req),
              reasonZh:
                '没有记录表明它的 brief 到达过任何 agent，这个维度即便被审查' +
                '过，也是基于这次 run 自行编写的 prompt',
            },
          ),
        );
      }
      missingRoleSelectors.push(selectorOf(req));
      continue;
    }
    buildableIdx += 1;
    const pick = assignment.get(buildableIdx);
    if (pick === undefined) {
      // Not assignable even under a MAXIMUM matching — so this is provably a
      // shortage of transcripts, not an artifact of claim order.
      // *最大*マッチングでも割り当てられない — したがって取得順の副作用ではなく、
      // トランスクリプトが足りないことが証明できる。
      const anyMatch = candidatesOf[buildableIdx].length > 0;
      // The drift rescue: no launch contains this block verbatim, but some
      // agent opened THIS role's brief and did real work. The brief-open is a
      // tool call the harness recorded — not prose, not something a
      // paraphrasing orchestrator can fabricate — and the brief is where the
      // dimension, the severity bar and the project rules live. Injective like
      // the matching above: a transcript already credited with a verbatim
      // block, or already rescued for another role, cannot certify a second
      // one. Only for `anyMatch === false`: when a verbatim launch exists but
      // was spent elsewhere, the one-agent-many-blocks diagnosis below is the
      // truer one.
      // ずれの救済: このブロックをそのまま含む起動はないが、あるエージェントが*この*役割の
      // ブリーフを開いて実際に作業した。ブリーフを開いたことはハーネスが記録したツール呼び出し
      // であり — 散文ではなく、言い換えるオーケストレーターが捏造できるものでもない — ブリーフには
      // 観点・重大度の基準・プロジェクトの規則がある。上のマッチングと同じく単射: すでに完全一致の
      // ブロックで認められたトランスクリプトや、別の役割で救済済みのトランスクリプトは、2 つ目を
      // 認定できない。`anyMatch === false` の場合だけ: 完全一致の起動が存在するが他で使われた
      // 場合は、下の「1 体に多数のブロック」という診断のほうがより正しい。
      if (!anyMatch) {
        // A role whose brief says it reads the diff must also show a diff
        // read — a drifted launch that dropped the read list is not rescued
        // on brief-open alone. Roles that legitimately never open the diff
        // (Build & Test, Issue Fidelity) are exempt by their own brief's
        // `readsDiff`; an unknown role fails safe and requires the read.
        // ブリーフが差分を読むとしている役割は、差分の読み取りも示さなければならない —
        // 読み取りリストを落としたずれた起動は、ブリーフを開いただけでは救済しない。正当に
        // 差分を開かない役割（Build & Test、Issue Fidelity）は自身のブリーフの `readsDiff` で
        // 免除される。不明な役割は安全側に倒し、読み取りを要求する。
        const needsDiff = req.role === 'chunk' || BRIEFS[req.role].readsDiff;
        const rescue = records.find(
          (r) =>
            !matchedRec.has(r) &&
            !rescued.has(r) &&
            r.successfulToolCalls > 0 &&
            (!needsDiff || r.diffToolCalls > 0) &&
            openedBriefOf(r, req.key),
        );
        if (rescue !== undefined) {
          rescued.add(rescue);
          // A chunk requirement rescued here was already noted by the chunk
          // loop above, which flags the same record — one NOTE per agent.
          // ここで救済したチャンクの要件は、同じ記録に印を付ける上のチャンクのループですでに
          // 注記済み — エージェント 1 体につき NOTE は 1 つ。
          if (req.role !== 'chunk') {
            driftedLaunches.push(
              `${roleLabel(req)} — no launch matched its block verbatim, ` +
                "but an agent opened this role's brief and did the work, so " +
                'the delivery stands',
            );
          }
          continue;
        }
      }
      missingRoles.push(
        disclose(
          roleLabel(req),
          anyMatch
            ? 'its prompt reached only an agent already credited with ' +
                'another block; one agent was given several blocks, and one ' +
                'transcript cannot certify two dimensions'
            : 'its prompt was built, but no agent on record was launched ' +
                'with it',
          {
            subject: publicRoleLabel(req),
            subjectZh: publicRoleLabelZh(req),
            reasonZh: anyMatch
              ? '它的 prompt 只到达了一个已被记入其他区块的 agent；一个 agent ' +
                '被塞进了多个区块，而一份运行记录无法为两个维度作证'
              : '它的 prompt 已构建，但没有任何 agent 有记录用它启动过',
          },
        ),
      );
      missingRoleSelectors.push(selectorOf(req));
      continue;
    }
    // The launch prompt points at the brief rather than containing it, because a
    // 4 652-character prompt is not a thing an orchestrator will paste twelve times
    // — measured, it delivered 2 893 of them and cut the rest — and a Step 3B review
    // of a real pull request has seventeen chunk agents whose briefs run to five
    // kilobytes apiece. Eighty-seven kilobytes, in one response. Which means the
    // instructions now arrive only if the agent opens the file. That is not a hope:
    // it is a tool call, and the harness wrote it down.
    //
    // Every role, territory agents included. Their brief is where the severity
    // definitions, the paging rule, the uncoverable rule and the project rules live.
    // 起動プロンプトはブリーフを含むのではなく指し示す。4 652 文字のプロンプトはオーケストレーターが
    // 12 回も貼り付けるものではなく — 計測では 2 893 文字を届けて残りを切った — 実際の PR の
    // Step 3B レビューには 17 体のチャンクエージェントがいて、ブリーフはそれぞれ 5 KB に及ぶ。
    // 1 回の応答で 87 KB である。つまり指示は、エージェントがファイルを開いたときにだけ届く。
    // それは希望ではない: ツール呼び出しであり、ハーネスが記録している。
    //
    // 担当範囲エージェントを含むすべての役割が対象。重大度の定義、ページ送りの規則、到達不能の
    // 規則、プロジェクトの規則はそのブリーフにある。
    const brief = briefPath(planPath, req.key);
    // The ASSIGNED transcript must have opened this requirement's brief. The
    // matching SEEDS on brief-opening edges, but maximizing satisfied
    // requirements can displace an opened match onto an unopened edge — so an
    // unread flag here describes this assignment, not an impossibility. That is
    // the right trade: missing-role claims stay provable, and an unread brief
    // still caps.
    // *割り当てられた*トランスクリプトが、この要件のブリーフを開いていなければならない。
    // マッチングはブリーフを開いた辺で*初期化*するが、満たされる要件を最大化すると、開いた
    // 一致が開いていない辺へ押し出されることがある — だからここでの未読フラグは不可能性では
    // なくこの割り当てを表す。それが正しいトレードオフである: 欠落した役割の主張は証明可能な
    // ままで、未読のブリーフは引き続き上限をかける。
    if (!openedBrief(pick, planPath, req.key)) {
      // The brief PATH is the operator's — it names the file to make the agent
      // open. The author's copy drops it: a filesystem path in a posted PR
      // body is the same register leak as a chunk id.
      // ブリーフの*パス*は運用者向け — エージェントに開かせるファイルを示す。作者向けの文面
      // からは落とす: 投稿される PR 本文のファイルシステムのパスは、チャンク ID と同じ種類の
      // 内部情報の漏れである。
      unreadBriefs.push(
        disclose(
          roleLabel(req),
          `never opened its brief (${brief}), so it reviewed without the ` +
            'instructions it was launched to follow',
          {
            subject: publicRoleLabel(req),
            reason:
              'never opened its brief, so it reviewed without the ' +
              'instructions it was launched to follow',
            subjectZh: publicRoleLabelZh(req),
            reasonZh: '从未打开自己的 brief，审查时缺失了它本应遵循的指令',
          },
        ),
      );
    }
  }

  const planned = plan.chunks.map((c) => c.id);
  const missingChunks = planned.filter(
    (id) => !covered.has(id) && !uncoverable.has(id),
  );
  // `check-coverage` prints its denominator from the plan, and the three
  // sets below are what it counts against it — this is what proves they agree.
  // `check-coverage` は分母を計画から出力し、下の 3 集合をそれに対して数える — これが両者の
  // 一致を証明する。
  assertChunkPartition(planned, {
    covered: [...covered],
    missing: missingChunks,
    uncoverable: [...uncoverable],
  });

  // Prior-attempt records that clear the SAME certification bar as a live
  // launch — the resumed run's recovered work. The bar is deliberately the
  // pairing predicates above, not "the file existed": a fabricated ledger
  // entry can point the reader at a directory, but only a harness transcript
  // whose launch verbatim-contains a CLI-built prompt and shows the brief or
  // the diff actually opened earns a count here.
  // 現在の起動と*同じ*認定基準を満たす以前の試行の記録 — 再開した実行が回復した作業。基準は
  // 意図的に上の対応付けの述語であり、「ファイルが存在した」ではない: 捏造した台帳エントリでも
  // 読み手をあるディレクトリに向けることはできるが、ここで数えられるのは、起動プロンプトが CLI の
  // 作ったプロンプトをそのまま含み、ブリーフか差分を実際に開いたことを示すハーネスのトランスクリプト
  // だけである。
  const certifies = (r: AgentRecord): boolean => {
    // Same bar as the coverage walk: a prior agent that never returned did
    // not finish, so it is not recovered work either — and "returned" means
    // terminal text, not progress narrated between tool calls.
    // 網羅の走査と同じ基準: 返答しなかった以前のエージェントは完了しておらず、回復した作業でも
    // ない — 「返答した」とは最終的な文面のことで、ツール呼び出しの合間の進捗報告ではない。
    if (!r.returned) return false;
    // A record whose own return declares ITS OWN chunk unreachable did not
    // review it; counting it as recovered would have the body announce work
    // "counted as reviewed" beside the gap that same record disclosed. The
    // veto is chunk-scoped like the walk's: a recovered whole-diff auditor
    // legitimately quotes the declarations it audited, and a quotation is
    // not a declaration.
    // 自身の返答で*自分の*チャンクを到達不能と宣言した記録はそれをレビューしていない。回復した
    // ものと数えると、本文は同じ記録が開示した欠落の横で「レビュー済みとして数えた」作業を
    // 告げてしまう。この拒否は走査と同じくチャンク単位: 回復した差分全体の監査役は監査した宣言を
    // 正当に引用し、引用は宣言ではない。
    const c = assignedChunk(r);
    if (declaresOwnUncoverable(r, c)) return false;
    if (c !== null) {
      const b = builtOf(`chunk-${c}`);
      return (
        b !== undefined &&
        wasDeliveredVerbatim(r.launchPrompt, b) &&
        r.diffToolCalls > 0
      );
    }
    for (const key of built.keys()) {
      const b = builtOf(key);
      if (b === undefined) continue;
      if (wasDeliveredVerbatim(r.launchPrompt, b) && openedBriefOf(r, key)) {
        return true;
      }
    }
    return false;
  };
  // NOT pushed through `disclose()`: that channel caps (compose-review folds
  // every disclosure into the unreviewed-dimension cap and the "Not
  // reviewed:" rendering), and recovered work is the OPPOSITE of a gap — a
  // capping entry here would downgrade every clean resumed run to COMMENT,
  // permanently, since the prior records never leave the ledger.
  // compose-review reads the count off this report and renders its own
  // non-capping continuity note, beside the other disclosed-but-not-capping
  // blocks (deferred lint, test-plan notes).
  // `disclose()` は*通さない*: その経路は上限をかける（compose-review はすべての開示を未レビュー
  // 観点の上限と "Not reviewed:" の表示にまとめる）が、回復した作業は欠落の*逆*である — ここで
  // 上限をかけるエントリを作ると、以前の記録は台帳から消えないので、きれいに再開したすべての
  // 実行が永久に COMMENT に格下げされる。compose-review はこのレポートから件数を読み、他の
  // 「開示するが上限をかけない」ブロック（保留した lint、テスト計画の注記）の横に、上限を
  // かけない独自の継続性の注記を表示する。
  const recoveredAgents = records.filter(
    (r) =>
      r.fromPriorSession &&
      certifies(r) &&
      // Not if a CURRENT record already satisfied the same obligation: the
      // count is what the continuity note reports, and announcing recovery
      // for superseded work would misdescribe what this run reused.
      // *現在の*記録がすでに同じ責務を満たしているなら数えない: この件数は継続性の注記が報告する
      // もので、置き換えられた作業について回復を告げると、この実行が何を再利用したかを誤って伝える。
      !supersededByCurrent(r, assignedChunk(r)),
  ).length;

  return {
    ok:
      blindAgents.length === 0 &&
      idleAgents.length === 0 &&
      unopenedAgents.length === 0 &&
      rewrittenPrompts.length === 0 &&
      missingRoles.length === 0 &&
      unreadBriefs.length === 0 &&
      // An uncoverable chunk is a disclosed gap, not coverage: a diff with a line
      // no read can reach was not reviewed, and the verdict may not be Approve on
      // its strength. `compose-review` already caps on it; the report must agree.
      // 到達不能なチャンクは網羅ではなく開示された欠落: どの読み取りも届かない行を持つ差分は
      // レビューされておらず、それを根拠に Approve にはできない。`compose-review` はすでにそれで
      // 上限をかけており、レポートも一致しなければならない。
      uncoverable.size === 0 &&
      unplannedDeclared.size === 0 &&
      missingChunks.length === 0,
    agents: records.length,
    recoveredAgents,
    blindAgents,
    idleAgents,
    unopenedAgents,
    rewrittenPrompts,
    driftedLaunches,
    missingRoles,
    missingRoleSelectors,
    disclosures,
    unreadBriefs,
    missingChunks,
    uncoverableChunks: [...uncoverable].sort((a, b) => a - b),
    unplannedDeclarations: [...unplannedDeclared].sort((a, b) => a - b),
    budgetGaps,
    coveredChunks: [...covered].sort((a, b) => a - b),
    plannedChunks: plan.chunks.map((c) => ({
      id: c.id,
      files: (c.files ?? [])
        .map((f) => f?.path)
        .filter((p): p is string => typeof p === 'string' && p !== ''),
    })),
    selectionDrift: planSelectionDrift(plan),
  };
}

/**
 * How a Step 4/5 step's agents got their prompt — five shapes, five different fixes.
 *
 * `ok` — an agent was launched with the prompt the CLI built, opened its brief,
 *   and — when the built prompt points at one — read the findings file.
 * `not-built` — `agent-prompt --role <r>` never ran. Decided before the transcripts
 *   are consulted (there is no brief whose open could be looked for), so it proves
 *   the builder was skipped — NOT that no agent ran: a hand-written launch with no
 *   brief on disk is invisible to this check, and the texts below say "if at all"
 *   because of it.
 * `not-launched` — the prompt was built and nothing was launched with it.
 * `rewritten` — an agent ran and opened the brief, but no agent got the built prompt
 *   intact: the orchestrator wrote the launch itself.
 * `brief-unread` — an agent got the built prompt and never opened the brief it names.
 * `findings-unread` — an agent got the built prompt and opened its brief, but never
 *   read the findings file the prompt points at. Since #8597 the verify/reverse-audit
 *   list rides that file (the block carries only the pointer), and the brief's read
 *   receipt does not cover it — an instruction-skipping agent could open the brief,
 *   skip the one instructed findings read, and rule on a list it never saw. The read
 *   is a tool call like the brief's, so it is checked the same way.
 *
 * 日本語
 * Step 4/5 の段階のエージェントがどうプロンプトを受け取ったか — 5 つの形と、それぞれ異なる修復。
 *
 * `ok` — CLI が作ったプロンプトでエージェントが起動され、ブリーフを開き、作ったプロンプトが
 *   指摘ファイルを指していればそれも読んだ。
 * `not-built` — `agent-prompt --role <r>` が一度も実行されなかった。トランスクリプトを見る前に
 *   決まる（開いたかを探すべきブリーフがない）ので、ビルダーが飛ばされたことは証明するが、
 *   エージェントが実行されなかったことは証明*しない*: ディスクにブリーフのない手書きの起動は
 *   この検査から見えず、下の文面が「if at all（実行されたとしても）」と言うのはそのためである。
 * `not-launched` — プロンプトは作られたが、それで起動されたものがない。
 * `rewritten` — エージェントが実行されてブリーフを開いたが、作ったプロンプトをそのまま受け
 *   取ったエージェントがいない: オーケストレーターが起動文を自分で書いた。
 * `brief-unread` — エージェントは作ったプロンプトを受け取ったが、それが名指しするブリーフを
 *   一度も開かなかった。
 * `findings-unread` — エージェントは作ったプロンプトを受け取りブリーフも開いたが、プロンプトが
 *   指す指摘ファイルを一度も読まなかった。#8597 以降、検証/逆監査のリストはそのファイルで渡され
 *   （ブロックはポインタだけを持つ）、ブリーフの読み取りの受領はそれを覆わない — 指示を飛ばす
 *   エージェントはブリーフを開き、指示された唯一の指摘の読み取りを飛ばし、見てもいないリストに
 *   判定を下せてしまう。その読み取りもブリーフと同じくツール呼び出しなので、同じ方法で検査する。
 * 【補足】文字列リテラルのユニオン型で、Java の enum のように網羅的な分岐に使う。
 * なお「five shapes」とあるが、'ok' を除く失敗の形は 5 つ（not-built 〜 findings-unread）である。
 */
type Delivery =
  | 'ok'
  | 'not-built'
  | 'not-launched'
  | 'rewritten'
  | 'brief-unread'
  | 'findings-unread';

/**
 * The shapes whose FIX is a BUILD — `agent-prompt --role …` — and so a
 * launch the round gate or the compose floor rules on. The other shapes'
 * FIX relaunches a prompt already printed, which no gate sees; a wall that
 * has closed cannot refuse it, so it is never waived.
 *
 * 日本語
 * FIX が*ビルド*（`agent-prompt --role …`）であり、したがってラウンドゲートや compose 床が判定
 * する起動になる形。他の形の FIX はすでに出力されたプロンプトの再起動で、どのゲートにも見えない。
 * 閉じた壁時計でもそれは拒否できないので、決して免除しない。
 */
const GATED_FIX: ReadonlySet<Delivery> = new Set<Delivery>([
  'not-built',
  'not-launched',
  'rewritten',
]);

/**
 * Two sentences per failed shape, for two different readers.
 *
 * `gap` goes into the posted review body, under `Not reviewed:` — a PR author
 * reads it, so it says what the review cannot certify and names no internal
 * command (`agent-prompt --findings …` is not something an author can run, and on
 * #7012 fourteen lines of exactly that register WERE the public review). `fix` is
 * the per-shape remediation, printed to stderr where the orchestrator reads — the
 * shapes exist because the fixes differ, and that precision belongs to
 * the reader who relaunches agents, not the one who reads the verdict.
 *
 * 日本語
 * 失敗した形ごとに 2 つの文を、異なる読み手のために持つ。
 *
 * `gap` は投稿されるレビュー本文の `Not reviewed:` の下に入る — PR の作者が読むので、レビューが
 * 何を保証できないかを述べ、内部コマンドは名指ししない（`agent-prompt --findings …` は作者が
 * 実行できるものではなく、#7012 ではまさにその種類の 14 行が公開レビューそのものだった）。`fix` は
 * 形ごとの修復で、オーケストレーターが読む stderr に出力する — 形が分かれているのは修復が違う
 * からで、その精度はエージェントを再起動する読み手のためのものであり、判定を読む読み手のため
 * ではない。
 */
interface GapEntry {
  /** Author-facing: what this review cannot certify, and why. （作者向け: このレビューが何を保証できないか、その理由。） */
  gap: string;
  /** `gap`, for the Chinese half of a bilingual posted body. （2 言語の投稿本文の中国語部分向けの `gap`。） */
  gapZh: string;
  /** Orchestrator-facing: the exact fix, printed to stderr. （オーケストレーター向け: 修復手順そのもの。stderr に出力する。） */
  fix: string;
}
// 【補足】`Exclude<Delivery, 'ok'>` は Delivery から 'ok' を除いたユニオン型。`Record<K, V>` と
// 組み合わせ、'ok' 以外のすべての形に文面を定義することを型で強制している（漏れはコンパイルエラー）。
type GapText = Record<Exclude<Delivery, 'ok'>, GapEntry>;

/**
 * The one rebuild command, spelled once. Role-aware where the roles genuinely
 * differ: an empty findings file is a legitimate early reverse-audit round and a
 * vacuous verification — a verifier that saw no findings clears the delivery
 * floor while verifying nothing, so the verify advice must not invite it. And
 * `--rules` rides along in both: `agent-prompt` rewrites the brief on every
 * build, so a rebuild without the rules file silently ships a rules-free brief
 * that every delivery check still passes.
 *
 * 日本語
 * 唯一の再ビルドコマンドを 1 か所で組み立てる。役割が本当に異なるところでは役割に応じて変える:
 * 空の指摘ファイルは逆監査の初期ラウンドでは正当だが、検証では無意味である — 指摘を見なかった
 * 検証役は何も検証せずに配達の最低条件を満たしてしまうので、検証向けの助言はそれを誘っては
 * ならない。また `--rules` は両方に付ける: `agent-prompt` はビルドのたびにブリーフを書き直すので、
 * 規則ファイルなしの再ビルドは、配達の検査をすべて通過する規則なしのブリーフを黙って出荷する。
 */
const rebuildFix = (role: 'verify' | 'reverse-audit', noun: string): string =>
  `build the prompt with \`"\${QWEN_CODE_CLI:-qwen}" review agent-prompt ` +
  `--plan <plan> --role ${role} --findings <file> [--rules <rules file>] ` +
  // --round is MANDATORY for a reverse-audit build (`agent-prompt` refuses a
  // round-less call — the label keys the record and the budget gate's
  // accounting), so the paste-and-run repair must not bracket it as optional:
  // an orchestrator honouring the bracket convention would have its first
  // repair attempt rejected. Verify genuinely takes it or not (only a repeat
  // verification round passes one), so its brackets stay.
  // 逆監査のビルドでは --round は*必須*（`agent-prompt` はラウンドなしの呼び出しを拒否する —
  // ラベルが記録と予算ゲートの集計のキーになる）ので、貼り付けて実行する修復でそれを省略可能の
  // 角括弧で囲んではならない: 角括弧の慣例に従うオーケストレーターの最初の修復が拒否されて
  // しまう。検証では本当に任意（繰り返しの検証ラウンドだけが渡す）なので角括弧のまま。
  (role === 'reverse-audit' ? `--round <k>\` ` : `[--round <k>]\` `) +
  (role === 'reverse-audit'
    ? `(an early round with nothing confirmed passes an empty file; `
    : `(pass the shard's findings, never an empty file — a verifier that sees ` +
      `no findings verifies nothing; `) +
  `pass --rules whenever the review loaded any, or the rebuilt brief silently ` +
  `drops the project rules) and launch an agent with EXACTLY what it prints — ` +
  `no hand-added ${noun} number` +
  // --round bakes in a ROUND number. Verify's noun is "shard", and a
  // parenthetical claiming --round bakes it in would send the reader to the
  // wrong flag — shards are already told apart by their findings digest.
  // --round が埋め込むのは*ラウンド*番号。検証の名詞は "shard" で、--round がそれを埋め込むと
  // いう括弧書きは読み手を誤ったフラグに向かわせる — シャードは指摘ダイジェストですでに区別
  // されている。
  (role === 'reverse-audit' ? ` (--round bakes it in)` : ``) +
  `, no summary of your own, no rewording`;

const REVERSE_AUDIT_GAP: GapText = {
  // Not "no auditor ran": a run that skipped the builder and hand-wrote the
  // launch leaves no brief file to open, so this shape is reached before the
  // transcripts are ever consulted — the check cannot see that auditor, and it
  // may not claim to. Same honest construction as the roster texts: what is
  // provable ("no brief was built"), then what that costs ("if at all").
  // 「監査役が実行されなかった」ではない: ビルダーを飛ばして起動文を手書きした実行は開くべき
  // ブリーフファイルを残さないので、この形はトランスクリプトを見る前に決まる — 検査はその
  // 監査役を見られず、見られないものを主張してはならない。ロスターの文面と同じ正直な構成:
  // 証明できること（「ブリーフが作られなかった」）、次にその代償（「実行されたとしても」）。
  'not-built': {
    gap:
      'no auditor was launched with a prompt this skill builds — the pass ' +
      'that hunts what the rest of the review missed ran, if at all, without ' +
      'the method its brief carries',
    gapZh:
      '没有审计 agent 是用本 skill 构建的 prompt 启动的——负责搜寻评审其余部分' +
      '遗漏问题的这道工序，即便运行过，也缺失了 brief 承载的方法',
    fix: rebuildFix('reverse-audit', 'round'),
  },
  // Same reach limit as `not-built`: a hand-written auditor that never opened
  // the brief lands here too (`rewritten` requires the brief-open), so this text
  // may not claim the pass did not run — only that it cannot be certified.
  // `not-built` と同じ到達の限界: ブリーフを一度も開かなかった手書きの監査役もここに来る
  // （`rewritten` にはブリーフを開いたことが必要）ので、この文面は工程が実行されなかったとは
  // 主張できない — 認定できないとだけ言える。
  'not-launched': {
    gap:
      'its prompt was built, but no agent was launched with it — the pass ' +
      'that hunts what the rest of the review missed ran, if at all, without ' +
      'the method its brief carries, and cannot be certified',
    gapZh:
      '它的 prompt 已构建，但没有 agent 用它启动——负责搜寻评审其余部分遗漏' +
      '问题的这道工序，即便运行过，也缺失了 brief 承载的方法，无法作证',
    fix: rebuildFix('reverse-audit', 'round'),
  },
  // `rewritten` is reached only after a successful call OPENED the brief — so
  // this text may not claim the method never arrived; the brief carries it, and
  // it demonstrably did. What is missing is the launch the CLI built: the folded
  // findings, the exact ranges, the guarantee the skill certifies against.
  // `rewritten` に来るのは成功した呼び出しがブリーフを*開いた*後だけ — だからこの文面は手法が
  // 届かなかったとは主張できない。手法はブリーフにあり、届いたことが示せる。欠けているのは CLI が
  // 作った起動である: まとめた指摘、正確な範囲、スキルが認定の基準とする保証。
  rewritten: {
    gap:
      'an auditor ran and opened its brief, but no agent was launched with the ' +
      'prompt the CLI built — the launch was written by hand, and what the ' +
      'agent was actually asked is not what this skill certifies',
    gapZh:
      '有审计 agent 运行并打开了自己的 brief，但没有 agent 是用 CLI 构建的 ' +
      'prompt 启动的——启动 prompt 是手写的，agent 实际被要求做的并不是本 ' +
      'skill 所认证的内容',
    fix: rebuildFix('reverse-audit', 'round'),
  },
  'brief-unread': {
    gap:
      'it was launched with the built prompt but never opened its brief, so it ' +
      'audited without the gaps-only method and the finding format it was ' +
      'launched to follow',
    gapZh:
      '它用构建的 prompt 启动，却从未打开自己的 brief，审计时缺失了只报缺口的' +
      '方法和它本应遵循的发现格式',
    fix:
      'relaunch with the same printed prompt — the agent must OPEN the brief ' +
      'file the prompt names; that read is the receipt',
  },
  'findings-unread': {
    gap:
      'it was launched with the built prompt and opened its brief, but never ' +
      'read the findings file the prompt points at, so it audited without ' +
      'the confirmed list it was launched against',
    gapZh:
      '它用构建的 prompt 启动并打开了自己的 brief，却从未读取 prompt 所指向的 ' +
      'findings 文件，审计时缺失了它本应对照的已确认发现列表',
    fix:
      'relaunch with the same printed prompt — the agent must OPEN the brief ' +
      'file AND read the findings file the prompt names; those reads are ' +
      'the receipt',
  },
};

const VERIFY_GAP: GapText = {
  // Same reach limit as the reverse-audit text above: `not-built` is decided
  // before the transcripts are consulted, so it may not assert nobody ran.
  // 上の逆監査の文面と同じ到達の限界: `not-built` はトランスクリプトを見る前に決まるので、
  // 誰も実行しなかったとは断言できない。
  'not-built': {
    gap:
      'the review posts findings, but no verifier was launched with a prompt ' +
      'this skill builds — they were ruled on, if at all, without the verdict ' +
      'bar its brief carries',
    gapZh:
      '本次评审发布了发现，但没有验证 agent 是用本 skill 构建的 prompt 启动的' +
      '——这些发现即便被裁定过，也缺失了 brief 承载的裁定标准',
    fix: rebuildFix('verify', 'shard'),
  },
  'not-launched': {
    gap:
      'its prompt was built, but no agent was launched with it, so the posted ' +
      'findings cannot be counted as verified',
    gapZh:
      '它的 prompt 已构建，但没有 agent 用它启动，发布的发现不能算作已验证',
    fix: rebuildFix('verify', 'shard'),
  },
  rewritten: {
    gap:
      'a verifier ran and opened its brief, but no agent was launched with the ' +
      'prompt the CLI built — the launch was written by hand, and the posted ' +
      'findings cannot be counted as verified against it',
    gapZh:
      '有验证 agent 运行并打开了自己的 brief，但没有 agent 是用 CLI 构建的 ' +
      'prompt 启动的——启动 prompt 是手写的，发布的发现不能算作经它验证',
    fix: rebuildFix('verify', 'shard'),
  },
  'brief-unread': {
    gap:
      'it was launched with the built prompt but never opened its brief, so it ' +
      'ruled on the findings without the verdict bar it was launched to apply',
    gapZh:
      '它用构建的 prompt 启动，却从未打开自己的 brief，裁定发现时缺失了它本应' +
      '使用的裁定标准',
    fix:
      'relaunch with the same printed prompt — the agent must OPEN the brief ' +
      'file the prompt names; that read is the receipt',
  },
  'findings-unread': {
    gap:
      'it was launched with the built prompt and opened its brief, but never ' +
      'read the findings file the prompt points at, so it ruled on findings ' +
      'it was never shown',
    gapZh:
      '它用构建的 prompt 启动并打开了自己的 brief，却从未读取 prompt 所指向的 ' +
      'findings 文件，等于在未见到这些发现的情况下作出裁定',
    fix:
      'relaunch with the same printed prompt — the agent must OPEN the brief ' +
      'file AND read the findings file the prompt names; those reads are ' +
      'the receipt',
  },
};

/**
 * Both steps down the same way is ONE failure with two subjects, not two
 * paragraphs. #7268's posted body carried the verify and reverse-audit
 * `rewritten` sentences back to back, near-identical but for the tail — the
 * same repetition the chunk grouping exists to kill, one layer up. Merged only
 * on an EXACT shape match: mixed shapes have different mechanisms and
 * different fixes, and a sentence vague enough to cover both would misname
 * one of them. Each text keeps both steps' consequences and both honesty
 * limits of its per-role twins: `not-built`/`not-launched` may not claim
 * nobody ran, `rewritten` may not claim the brief never arrived. The
 * remediation stays per-role — the two rebuild commands differ.
 *
 * 日本語
 * 両方の段階が同じ形で失敗しているなら、それは 2 段落ではなく、主語が 2 つある 1 つの失敗である。
 * #7268 の投稿本文は、検証と逆監査の `rewritten` の文を、末尾以外ほぼ同一のまま続けて載せていた
 * — チャンクのグループ化がなくそうとしている繰り返しが、1 段上の層で起きていた。まとめるのは形が
 * *完全に*一致する場合だけ: 異なる形は仕組みも修復も異なり、両方を覆えるほど曖昧な文はどちらかを
 * 誤って名指しする。各文面は、役割ごとの対の文面が持つ両段階の結果と両方の正直さの限界を保つ:
 * `not-built`/`not-launched` は誰も実行しなかったと主張できず、`rewritten` はブリーフが届かな
 * かったと主張できない。修復は役割ごとのまま — 2 つの再ビルドコマンドは異なる。
 */
const COMBINED_STEP45_GAP: Record<
  Exclude<Delivery, 'ok'>,
  { en: string; zh: string }
> = {
  'not-built': {
    en:
      'neither the verifier nor the reverse auditor was launched with a prompt ' +
      'this skill builds — the posted findings were ruled on, and the misses ' +
      'the rest of the review left were hunted, if at all, without the briefs ' +
      'this skill certifies against',
    zh:
      '验证 agent 与反向审计 agent 都没有用本 skill 构建的 prompt 启动——发布的' +
      '发现即便被裁定过、评审其余部分遗漏的问题即便被搜寻过，也都缺失了本 ' +
      'skill 用以认证的 brief',
  },
  'not-launched': {
    en:
      'both prompts were built, but no agent was launched with either — the ' +
      'posted findings cannot be counted as verified, and the pass that hunts ' +
      'what the rest of the review missed cannot be certified',
    zh:
      '两份 prompt 都已构建，但都没有 agent 用它们启动——发布的发现不能算作已' +
      '验证，搜寻评审遗漏问题的工序也无法作证',
  },
  rewritten: {
    en:
      'each ran and opened its brief, but neither was launched with the prompt ' +
      'the CLI built — the launches were written by hand, so the posted ' +
      'findings cannot be counted as verified, and what the agents were ' +
      'actually asked is not what this skill certifies',
    zh:
      '两者都运行并打开了各自的 brief，但都不是用 CLI 构建的 prompt 启动的——' +
      '启动 prompt 是手写的，发布的发现不能算作已验证，agent 实际被要求做的也' +
      '不是本 skill 所认证的内容',
  },
  'brief-unread': {
    en:
      'each was launched with its built prompt and never opened its brief, so ' +
      'the findings were ruled on without the verdict bar, and the audit ran ' +
      'without the gaps-only method it was launched to follow',
    zh:
      '两者都用构建的 prompt 启动，却都从未打开自己的 brief——发现的裁定缺失了' +
      '裁定标准，审计也缺失了它本应遵循的只报缺口的方法',
  },
  'findings-unread': {
    en:
      'each was launched with its built prompt and opened its brief, but never ' +
      'read the findings file its prompt points at, so the findings were ' +
      'ruled on by agents never shown them, and the audit ran without the ' +
      'confirmed list it was launched against',
    zh:
      '两者都用构建的 prompt 启动并打开了各自的 brief，却都未读取 prompt 所指向' +
      '的 findings 文件——发现是在裁定者未见到它们的情况下被裁定的，审计也缺失' +
      '了它本应对照的已确认发现列表',
  },
};

// 【補足】verificationGaps() の結果。compose-review.ts が判定の上限と本文の開示に使う。
export interface VerificationReport {
  /** True when every required Step 4/5 agent ran and read its brief. （Step 4/5 の必須エージェントがすべて実行され、ブリーフを読んだ場合に true。） */
  ok: boolean;
  /**
   * The Step 4/5 gaps, structural — subject and reason apart, in both body
   * languages, so `compose-review` never recovers a boundary from rendered
   * prose (reparsing was the bug the disclosure entries already fixed).
   * These reach the POSTED review body: author-facing register, no internal
   * commands.
   *
   * 日本語
   * Step 4/5 の欠落を構造化したもの — subject と reason を分け、本文の両言語で持つ。
   * `compose-review` が表示済みの散文から境界を復元しないようにするため（再解析は、開示エントリが
   * すでに直した不具合だった）。これらは*投稿*されるレビュー本文に届く: 作者向けの言い回しで、
   * 内部コマンドは含めない。
   */
  gaps: Array<{
    subject: string;
    reason: string;
    subjectZh: string;
    reasonZh: string;
  }>;
  /**
   * The per-shape fix for each gap, in the same order — for stderr, where the
   * orchestrator reads. Never rendered into the body.
   *
   * 日本語
   * 各欠落に対する形ごとの修復（同じ順序）— オーケストレーターが読む stderr 用。本文には決して
   * 表示しない。
   */
  remediation: string[];
  /**
   * The FIXes withheld because the plan's wall would refuse the build they
   * name, one sentence each with the gate's own arithmetic — for stderr as
   * `NOTE:` lines beside the FIX lines, so a gap that posts without a FIX
   * is explained rather than silent. Never rendered into the body.
   *
   * 日本語
   * 計画の壁時計がその FIX の示すビルドを拒否するために保留した FIX。それぞれゲート自身の計算を
   * 添えた 1 文 — stderr で FIX 行の横に `NOTE:` 行として出し、FIX なしで投稿される欠落を黙らせず
   * 説明する。本文には決して表示しない。
   */
  waived: string[];
  /**
   * True when this review posts findings and NO verifier's delivery came back
   * clean — the structured form of the `verification — …` gap line, for the
   * verdict computation. A Request changes is "earned by a confirmed
   * Critical", and this is the bit that says the confirmation never happened;
   * parsing the gap text for it would put the verdict at the mercy of a
   * wording change.
   *
   * 日本語
   * このレビューが指摘を投稿し、かつどの検証役の配達もきれいに戻ってこなかった場合に true —
   * `verification — …` の欠落行を判定計算のために構造化したもの。Request changes は「確認済みの
   * Critical によって得られる」もので、これはその確認が行われなかったことを示すビットである。
   * そのために欠落の文面を解析すると、判定が文言の変更に左右されてしまう。
   */
  unverifiedFindings: boolean;
}

/**
 * Drop a PRIOR attempt's agents that never returned.
 *
 * A session that died mid-flight left records whose findings never existed:
 * the agent opened its brief, said nothing, and the process went away. Such a
 * record still carries a recorded prompt and an opened brief, which is the
 * whole of the Step 4/5 delivery floor — so left in, it certifies a
 * verification nobody performed. An empty return in the CURRENT session is a
 * different thing entirely: an agent still running, which the idle checks own.
 *
 * Every CERTIFYING gate goes through here — coverage and the Step 4/5
 * floor. Two run-scoped readers do not call this helper but enforce the
 * same `returned` requirement at their own sites: the layer-audit
 * corroboration filter and the retirement scheduler's classify pipeline.
 * The earlier premise for exempting them — "an empty return already
 * contributes nothing" — was true only of EMPTY returns: `returned ===
 * false` also covers non-empty narration followed by tool traffic, and a
 * died-mid-flight auditor's receipt-shaped narration corroborated layers
 * and retired chunks through both readers. Their filters are pinned in
 * their own suites; this note exists so the next reader does not
 * reintroduce the exemption on the old premise.
 *
 * 日本語
 * *以前の*試行のエージェントのうち、返答しなかったものを除く。
 *
 * 途中で死んだセッションは、指摘が存在しなかった記録を残す: エージェントはブリーフを開き、
 * 何も言わず、プロセスは消えた。そのような記録も記録済みプロンプトと開いたブリーフを持ち、
 * それは Step 4/5 の配達の最低条件のすべてである — だから残すと、誰も行っていない検証を認定
 * してしまう。*現在の*セッションでの空の返答はまったく別物で、まだ実行中のエージェントであり、
 * idle の検査が扱う。
 *
 * *認定する*ゲート — 網羅と Step 4/5 の最低条件 — はすべてここを通る。実行単位の 2 つの読み手は
 * このヘルパーを呼ばないが、それぞれの場所で同じ `returned` 要件を課している: layer-audit の
 * 裏付けフィルターと、退役スケジューラーの分類パイプラインである。以前それらを免除していた前提
 * —「空の返答はすでに何も寄与しない」— は*空の*返答にしか成り立たなかった: `returned === false`
 * はツール通信が後に続く空でない語りも含み、途中で死んだ監査役の受領証のような語りが、両方の
 * 読み手を通じて層を裏付け、チャンクを退役させていた。両者のフィルターはそれぞれのテストスイートで
 * 固定されている。この注記は、次の読み手が古い前提で免除を再導入しないためにある。
 */
function liveRecords(all: AgentRecord[]): AgentRecord[] {
  // `returned`, not merely non-empty: `finalText` keeps the last non-empty
  // assistant text, which includes progress narrated between tool calls — an
  // agent that opened its inputs, said "reading the diff now…" and died
  // carries plausible text that certifies nothing. A record with tool
  // traffic after its text never returned.
  // 単に空でないことではなく `returned` を見る: `finalText` は最後の空でないアシスタントの文面を
  // 保持し、それにはツール呼び出しの合間の進捗の語りも含まれる — 入力を開き「今から差分を読みます…」
  // と言って死んだエージェントは、何も認定しないもっともらしい文面を持っている。文面の後に
  // ツール通信がある記録は返答していない。
  return all.filter((r) => !(r.fromPriorSession && !r.returned));
}

/**
 * Did Step 4 (verify) and Step 5 (reverse audit) actually run, and read their
 * briefs?
 *
 * `check-coverage` proves Step 3 was done — but it runs at Step 3D, *before* these
 * two, so its roster (`requiredAgents`) cannot reach them. And their count is not
 * in the plan: verify shards on the finding count (`ceil(N/8)`), reverse audit
 * loops until it goes dry. So this is not an exact roster — it is a floor, and it
 * is asked only by `compose-review`, which runs at high AND medium effort. High
 * requires both steps; medium runs verify but skips the reverse audit by design
 * (see `balancedMedium` below), so at medium the reverse-audit floor becomes a
 * Comment cap, not a repairable gap. Low emits no verdict, calls no
 * `compose-review`, and never reaches here.
 *
 * The floor is deliberately one agent per step, for the failure it exists to catch:
 * the step skipped **wholesale**, or run with agents that never opened their brief —
 * the same silent omission the rest of this file is a response to. Per-chunk
 * completeness of a Step 3B reverse audit is the orchestrator's Step 5 loop
 * contract, disclosed through `unreviewedDimensions` when a scope is left
 * outstanding; this does not re-litigate it.
 *
 * Like everything here, nothing is supplied by the caller but the plan path. The
 * proof is the intersection of two artifacts with different authors: the prompt the
 * CLI recorded building (`reverse-audit` / `reverse-audit--chunk-N` / `verify`) and
 * the harness's transcript of an agent launched with it that opened its brief.
 *
 * 日本語
 * Step 4（検証）と Step 5（逆監査）は実際に実行され、ブリーフを読んだか。
 *
 * `check-coverage` は Step 3 が行われたことを証明する — しかしそれは Step 3D、つまりこの 2 つの
 * *前*に実行されるので、そのロスター（`requiredAgents`）はこれらに届かない。しかもその数は計画に
 * ない: 検証は指摘数に応じてシャード化し（`ceil(N/8)`）、逆監査は何も出なくなるまでループする。
 * だからこれは厳密なロスターではなく最低条件であり、尋ねるのは high と medium の努力度で実行される
 * `compose-review` だけである。high は両方の段階を要求する。medium は検証を実行するが逆監査は設計上
 * 飛ばす（下の `balancedMedium` を参照）ので、medium では逆監査の最低条件は修復可能な欠落ではなく
 * Comment への上限になる。low は判定を出さず、`compose-review` を呼ばず、ここに到達しない。
 *
 * 最低条件は意図的に段階ごとに 1 体。捕まえるべき失敗のためである: 段階が**丸ごと**飛ばされた、
 * あるいはブリーフを一度も開かなかったエージェントで実行された — このファイルの他の部分が対処
 * している黙った欠落と同じもの。Step 3B の逆監査のチャンク単位の完全性はオーケストレーターの
 * Step 5 ループの約束事で、範囲が残された場合は `unreviewedDimensions` で開示される。ここでは
 * それを蒸し返さない。
 *
 * ここの他のすべてと同様、呼び出し側が供給するのは計画のパスだけである。証明は、作者の異なる
 * 2 つの成果物の共通部分である: CLI が作成したと記録したプロンプト（`reverse-audit` /
 * `reverse-audit--chunk-N` / `verify`）と、それで起動されブリーフを開いたエージェントのハーネスの
 * トランスクリプト。
 * 【補足】呼び出し元: packages/cli/src/commands/review/compose-review.ts。
 */
export function verificationGaps(
  planPath: string,
  opts: { postsFindings: boolean },
  env: NodeJS.ProcessEnv = process.env,
): VerificationReport {
  const { plan, mtimeMs } = readPlan(planPath);
  // Run-scoped for the same reason as `coverageFromTranscripts`: a resumed
  // run's Step 4/5 evidence may sit in the interrupted attempt's session dir.
  // `coverageFromTranscripts` と同じ理由で実行単位にする: 再開した実行の Step 4/5 の証拠は、
  // 中断した試行のセッションディレクトリにあるかもしれない。
  const records = liveRecords(
    readRunTranscripts(planPath, mtimeMs, env, plan.diffPathAbsolute, {
      currentDirOptional: true,
    }),
  );
  const built = readRecordedPrompts(planPath);
  const gaps: VerificationReport['gaps'] = [];
  const remediation: string[] = [];
  const waived: string[] = [];
  // The balanced (medium) tier deliberately skips Step 5 (reverse audit). Read
  // the effort from the plan, so this reader and the roster agree. At medium the
  // absent reverse audit is a by-design omission that caps the verdict at Comment
  // — NOT a gap to repair: flagging it missing, and emitting a FIX line telling
  // the orchestrator to run it, made the one mandated repair round rebuild the
  // full high pipeline and escalate every medium review back to high. Verify
  // (Step 4) still runs at medium, so its floor below is untouched.
  // バランス型（medium）の段階は Step 5（逆監査）を意図的に飛ばす。努力度は計画から読み、この
  // 読み手とロスターを一致させる。medium での逆監査の不在は設計上の省略で、判定を Comment に
  // 上限付けする — 修復すべき欠落*ではない*: それを欠落と印を付け、実行せよという FIX 行を
  // オーケストレーターに出していたせいで、義務付けられた 1 回の修復ラウンドが high のパイプライン
  // 全体を作り直し、すべての medium レビューを high に格上げしていた。検証（Step 4）は medium でも
  // 実行するので、下のその最低条件は変わらない。
  const balancedMedium = (plan as { effort?: unknown }).effort === 'medium';
  const focusedNavigation = plan.reviewProfile === DOCS_NAV_PROFILE;

  // How a step's agents actually got their prompt. The floor needs the shapes
  // apart, not one boolean, because the fix for each is different — and a refusal
  // that names the wrong one is a refusal that gets argued with.
  //
  // Dogfooded, exactly that happened: an auditor HAD run and HAD opened its brief;
  // the orchestrator had merely rewritten the launch prompt. The gap said "no agent
  // was launched with it that opened its brief" — false as written. The orchestrator
  // read it, called it "a transcript visibility issue", and reported an **Approve**
  // over the capped verdict. It was wrong about the mechanism and right that the
  // message did not describe what happened. So the message describes what happened.
  // 段階のエージェントが実際にどうプロンプトを受け取ったか。最低条件には真偽値 1 つではなく、
  // 区別された形が必要である。修復がそれぞれ異なり、誤った形を名指しする拒否は反論されるからだ。
  //
  // 実運用で、まさにそれが起きた: 監査役は実行*されて*おり、ブリーフも開いて*いた*。オーケスト
  // レーターが起動プロンプトを書き換えただけだった。欠落は「ブリーフを開いたエージェントで、それで
  // 起動されたものはない」と述べた — 書かれたとおりなら誤りである。オーケストレーターはそれを
  // 読んで「トランスクリプトの可視性の問題」と呼び、上限付きの判定を無視して **Approve** を報告
  // した。仕組みについては誤っていたが、メッセージが起きたことを説明していないという点では正し
  // かった。だからメッセージは起きたことを説明する。
  const deliveryOf = (key: string): Delivery => {
    const b = built.get(key);
    if (b === undefined || b.trim() === '') return 'not-built';
    // Match the brief as a whole JSON string value, quotes included — the same
    // lesson `parseTranscript` learned for the diff path: a bare substring credits
    // `…/x.brief.md.bak` for `…/x.brief.md`. `successfulCallArgs` are already
    // `JSON.stringify(args)`, so the quoted path is what a real read of the brief
    // leaves in them. The findings file — the list a findings-role block points
    // at since #8597 — is matched the same way: the pointer comes from the
    // recorded prompt itself (a per-chunk key and its round's findings file
    // are keyed differently, so the key cannot derive the path), and a prompt
    // with no pointer (an empty early round, a pre-#8597 inlined list, or a
    // round whose findings-file write failed and fell back to inlining) owes
    // no findings read. Deliberate weakening versus the inlined shape this
    // replaced: the floor proves the findings file was OPENED (one successful
    // read_file of the path — no other tool's args count), not that it was
    // paged to completion — `read_file` truncates, so a first-page-only read
    // still leaves a matching serialized pointer (the needle built inside `readFindingsPointer`).
    // The old `wasDeliveredVerbatim` required the whole list in the delivered
    // prompt; the pointer proves delivery of the pointer line, not receipt of
    // the whole list. Accepted: the brief now orders the full read, and a
    // verifier that under-reads surfaces in the verdicts it gets wrong.
    // ブリーフは引用符を含めた JSON 文字列値全体として照合する — `parseTranscript` が差分のパスで
    // 学んだのと同じ教訓: 素の部分一致では `…/x.brief.md` に対して `…/x.brief.md.bak` を認めて
    // しまう。`successfulCallArgs` はすでに `JSON.stringify(args)` なので、ブリーフを本当に読めば
    // 引用符付きのパスが残る。指摘ファイル — #8597 以降、指摘を扱う役割のブロックが指すリスト —
    // も同じ方法で照合する: ポインタは記録済みプロンプト自体から取る（チャンク単位のキーとその
    // ラウンドの指摘ファイルはキーの付け方が異なるので、キーからパスは導けない）。ポインタのない
    // プロンプト（空の初期ラウンド、#8597 以前のインラインのリスト、指摘ファイルの書き込みに失敗して
    // インラインにフォールバックしたラウンド）には指摘を読む義務はない。置き換え前のインライン形式と
    // 比べて意図的に弱めている: 最低条件が証明するのは指摘ファイルが*開かれた*こと（そのパスに
    // 対する成功した read_file 1 回 — 他のツールの引数は数えない）であり、最後までページ送りした
    // ことではない — `read_file` は切り詰めるので、1 ページ目だけの読み取りでも一致するシリアライズ
    // 済みのポインタ（`readFindingsPointer` の中で作る検索文字列）が残る。以前の `wasDeliveredVerbatim`
    // は届いたプロンプトにリスト全体を要求したが、ポインタが証明するのはポインタ行の配達であって、
    // リスト全体の受領ではない。これは許容する: ブリーフは今や全文の読み取りを命じており、読み
    // 足りない検証役は誤った判定として表に出る。
    const opened = (r: AgentRecord) => openedBrief(r, planPath, key);
    const findingsPointer = findingsPointerOf(b);
    const readTheFindings = (r: AgentRecord) =>
      readFindingsPointer(r, findingsPointer);
    const gotTheBuiltPrompt = records.filter((r) =>
      wasDeliveredVerbatim(r.launchPrompt, b),
    );
    if (gotTheBuiltPrompt.some((r) => opened(r) && readTheFindings(r))) {
      return 'ok';
    }
    if (gotTheBuiltPrompt.some(opened)) return 'findings-unread';
    if (gotTheBuiltPrompt.length > 0) return 'brief-unread';
    // Nothing was launched with the built prompt. Did anything open this key's brief
    // anyway? Then an agent DID run — on a launch the orchestrator wrote itself. A
    // different failure, with a different fix, and the one the message used to deny.
    // 作ったプロンプトで起動されたものはない。それでもこのキーのブリーフを開いたものはあるか。
    // あればエージェントは*実行された* — オーケストレーターが自分で書いた起動で。別の失敗で、
    // 修復も別であり、以前のメッセージが否定していたものである。
    if (records.some(opened)) return 'rewritten';
    return 'not-launched';
  };

  /**
   * Narrow a step's keys to the CURRENT findings digest.
   *
   * `verify--<digest>` is one key per shard per digest, and the records
   * accumulate: a run that finds new Criticals writes a new digest's keys
   * beside the old ones. Taking the best delivery across ALL of them let a
   * verifier that succeeded against an EARLIER findings list satisfy the floor
   * for a list it never opened — and widening the record set to prior sessions
   * is what made that reachable in practice.
   *
   * The digest's own findings file dates it. Keys written together (the shards
   * of one digest) land within the same moment, so the newest file plus a
   * small window is the current set; anything older is a previous list's
   * verification and does not vouch for this one. Keys with no findings file
   * on disk stay in: they cannot be dated, and they also cannot reach `ok` —
   * `deliveryOf` requires the findings read — so they can only make the
   * verdict stricter.
   *
   * 日本語
   * 段階のキーを*現在の*指摘ダイジェストのものに絞る。
   *
   * `verify--<digest>` はダイジェストごと・シャードごとに 1 つのキーで、記録は蓄積する: 新しい
   * Critical を見つけた実行は、古いキーの横に新しいダイジェストのキーを書く。それら*すべて*の
   * 中で最良の配達を採ると、*以前の*指摘リストに対して成功した検証役が、開いてもいないリストの
   * 最低条件を満たしてしまっていた — そして記録の範囲を以前のセッションに広げたことで、それが
   * 実際に起こり得るようになった。
   *
   * ダイジェスト自身の指摘ファイルがその日時を示す。一緒に書かれたキー（1 つのダイジェストの
   * シャード）は同じ瞬間に書かれるので、最新のファイルと小さな窓が現在の集合になる。それより
   * 古いものは以前のリストの検証で、このリストを保証しない。ディスクに指摘ファイルがないキーは
   * 残す: 日時が分からないが、`ok` にも到達できない — `deliveryOf` は指摘の読み取りを要求する
   * — ので、判定をより厳しくすることしかできない。
   */
  const currentDigestKeys = (planPath: string, keys: string[]): string[] => {
    // A key with no findings file is dated by its PROMPT RECORD instead —
    // the `<key>.txt` the builder always writes. Dropping undatable keys
    // whenever any dated key existed failed in the mirror direction: when
    // the CURRENT digest's findings write failed (the documented
    // `writeFindingsFile` → inline fallback), its keys were the undatable
    // ones, the window kept the PREVIOUS round's dated cluster, and the
    // floor passed `ok` on an earlier list's verifier — certifying a
    // verification that never happened. The record file dates every built
    // key, so the current generation stays in the window and a genuinely
    // stale pointerless generation still falls out of it.
    // 指摘ファイルのないキーは、代わりに*プロンプト記録* — ビルダーが必ず書く `<key>.txt` — で
    // 日時を決める。日時のあるキーが 1 つでもあれば日時の分からないキーを捨てる方式は、逆方向で
    // 失敗した: *現在の*ダイジェストの指摘ファイルの書き込みが失敗した（文書化された
    // `writeFindingsFile` → インラインへのフォールバック）とき、日時が分からないのは現在のキーの
    // ほうで、窓には*前の*ラウンドの日時付きのまとまりが残り、最低条件は以前のリストの検証役で
    // `ok` を通し — 行われていない検証を認定していた。記録ファイルは作られたすべてのキーの日時を
    // 示すので、現在の世代は窓に残り、本当に古いポインタなしの世代は窓から外れる。
    const dated: Array<{ key: string; mtimeMs: number }> = [];
    const undatable: string[] = [];
    for (const key of keys) {
      try {
        dated.push({
          key,
          mtimeMs: statSync(findingsFilePath(planPath, key)).mtimeMs,
        });
      } catch {
        try {
          dated.push({
            key,
            mtimeMs: statSync(recordedPromptPath(planPath, key)).mtimeMs,
          });
        } catch {
          undatable.push(key);
        }
      }
    }
    if (dated.length === 0) return keys;
    const newest = Math.max(...dated.map((d) => d.mtimeMs));
    return dated
      .filter((d) => d.mtimeMs >= newest - DIGEST_WINDOW_MS)
      .map((d) => d.key);
  };

  /** The best shape across a step's keys — the floor is one agent, not all of them. （段階のキー全体での最良の形。最低条件は全員ではなく 1 体。） */
  const bestDelivery = (keys: string[]): Delivery => {
    if (keys.length === 0) return 'not-built';
    const rank: Record<Delivery, number> = {
      ok: 0,
      'findings-unread': 1,
      'brief-unread': 2,
      rewritten: 3,
      'not-launched': 4,
      'not-built': 5,
    };
    return keys
      .map(deliveryOf)
      .sort((a, b) => rank[a] - rank[b])[0] as Delivery;
  };

  // Step 5: reverse audit. Required on EVERY high-effort review — it is the pass
  // that hunts what Step 3 missed, and a verdict that never ran it cannot certify
  // the diff complete, least of all a clean one (a zero-finding review is exactly
  // when a second look matters most). 3A records it under `reverse-audit`; 3B under
  // `reverse-audit--chunk-N`, one per chunk. The floor is one: at least one auditor
  // ran and read its brief. Matched on the role name and the universal `--` key
  // separator rather than the exact `--chunk-<n>` shape, so a change to how the
  // chunk suffix is spelled does not silently drop every per-chunk key here.
  // Step 5: 逆監査。high の努力度のレビューでは*毎回*必須 — Step 3 が見逃したものを探す工程で、
  // それを実行しなかった判定は差分を完全と認定できず、きれいな判定ならなおさらである（指摘ゼロの
  // レビューこそ、2 度目の目が最も重要な場面）。3A は `reverse-audit` で、3B はチャンクごとに
  // `reverse-audit--chunk-N` で記録する。最低条件は 1: 少なくとも 1 体の監査役が実行されブリーフを
  // 読んだこと。`--chunk-<n>` の厳密な形ではなく、役割名と共通の `--` キー区切りで照合するので、
  // チャンク接尾辞の綴りが変わってもここでチャンク単位のキーが黙って全部落ちることはない。
  const reverseKeys = [...built.keys()].filter(
    (k) => k === 'reverse-audit' || k.startsWith('reverse-audit--'),
  );
  // Narrowed to the current digest exactly like the verify floor below:
  // reverse keys accumulate per round/digest the same way, and ranging over
  // all of them let a round-1 auditor's delivered receipt satisfy the floor
  // after the findings list changed and the current round's audit was never
  // delivered — with the prior-session widening making that stale auditor
  // reachable across attempts too.
  // 下の検証の最低条件とまったく同じく現在のダイジェストに絞る: 逆監査のキーも同じように
  // ラウンド/ダイジェストごとに蓄積し、全部を対象にすると、指摘リストが変わり現在のラウンドの
  // 監査が届いていないのに、ラウンド 1 の監査役の配達済みの受領で最低条件を満たしてしまった —
  // しかも以前のセッションへの拡大で、その古い監査役が試行をまたいで到達可能になっていた。
  const reverse = bestDelivery(currentDigestKeys(planPath, reverseKeys));
  // A TIME-budget stop marker means the round builder refused the reverse
  // audit on the run's time budget. Exactly ONE gap shape is then by design:
  // `not-built` — the refusal writes no record, so an audit with no records
  // is the audit the gate stopped, and the gap's FIX (rebuild the round)
  // would be refused by the very gate that stopped it — exit 4,
  // deterministically, time only moves forward. compose-review synthesizes
  // the marker's own disclosure instead: it names the stop honestly and caps
  // the verdict. Every OTHER shape describes a round that predates the
  // refusal — a built round nobody launched, a launch the orchestrator
  // rewrote, a brief never opened — and those disclosures are still owed: a
  // hand-written round-1 launch is exactly as undelivered when round 3 later
  // hits the budget, and suppressing it would let "stopped before round 3"
  // imply the rounds that did run were faithful.
  //
  // Only the time-budget cause earns this exemption. A ROUND-CAP stop does
  // NOT: the cap gate refuses only `round > cap`, so the not-built gap's FIX
  // (rebuild `--round 1`) is admitted, and a run whose wall still holds —
  // every healthy local run — has nothing to refuse it either: the
  // monotone-refusal premise fails twice. So a round-cap marker leaves the
  // not-built gap and its rebuild remediation owed, exactly as if no marker
  // were present.
  //
  // The wall is a separate question, asked separately, and it answers only
  // for the REMEDIATION: a FIX whose build the gate would refuse is not
  // owed, but the disclosure it would have repaired still is — a run that
  // burned its wall without building an auditor must say so, and the
  // round-cap disclosure (`roundCapStopDisclosure`) claims the opposite. So
  // the wall waives the rebuild FIX and never a gap, for any reverse-audit
  // shape (the FIX is the same build), marker or no marker; and the verify
  // FIX likewise, when the compose floor would refuse the verifier build.
  // Priced the way the gate prices the named build — one auditor, the
  // gate's own estimator over the same stamps — not at a flat constant,
  // which would answer for a different round. (On a 3B plan the
  // orchestrator rebuilds with `--all-chunks`, priced one auditor per
  // chunk — wider only inside the in-flight window, so this errs toward
  // keeping the FIX.) Asked at compose time; the wall only closes
  // further afterwards. Only a FIX that IS such a build is waived: the
  // relaunch shapes (`brief-unread`, `findings-unread`) re-run an already
  // printed prompt, which no gate rules on, so those stay owed.
  // *時間予算*による停止マーカーは、ラウンドのビルダーが実行の時間予算を理由に逆監査を拒否した
  // ことを意味する。そのとき設計上生じる欠落の形はちょうど*1 つ*: `not-built` — 拒否は記録を
  // 書かないので、記録のない監査はゲートが止めた監査であり、その欠落の FIX（ラウンドの再ビルド）は
  // まさにそれを止めたゲートに拒否される — 終了コード 4、決定的に、時間は進むだけだから。
  // compose-review は代わりにマーカー自身の開示を合成する: 停止を正直に名指しし、判定に上限を
  // かける。*それ以外*の形はすべて拒否より前のラウンドを表す — 作ったが誰も起動しなかった
  // ラウンド、オーケストレーターが書き換えた起動、一度も開かれなかったブリーフ — そしてそれらの
  // 開示は依然として必要である: 手書きのラウンド 1 の起動は、後でラウンド 3 が予算に達しても
  // 同じく未配達であり、それを抑止すると「ラウンド 3 の前に停止」が、実行されたラウンドは忠実
  // だったかのように匂わせてしまう。
  //
  // この免除を受けるのは時間予算の原因だけ。*ラウンド上限*の停止は受け*ない*: 上限ゲートが拒否
  // するのは `round > cap` だけなので、not-built の欠落の FIX（`--round 1` の再ビルド）は受け入れ
  // られ、壁時計がまだ残る実行 — 健全なローカル実行すべて — にもそれを拒否するものはない: 単調な
  // 拒否という前提が二重に崩れる。だからラウンド上限のマーカーでは、not-built の欠落とその再ビルドの
  // 修復は、マーカーがない場合とまったく同じく必要なままである。
  //
  // 壁時計は別の問いで、別に尋ね、答えるのは*修復*についてだけである: ゲートが拒否するビルドの
  // FIX は不要だが、それが修復したはずの開示はなお必要である — 監査役を作らずに壁時計を使い
  // 切った実行はそう言わなければならず、ラウンド上限の開示（`roundCapStopDisclosure`）はその逆を
  // 主張する。だから壁時計が免除するのは再ビルドの FIX であって欠落ではなく、逆監査のどの形でも
  // （FIX は同じビルド）、マーカーの有無にかかわらずそうである。検証の FIX も同様で、compose 床が
  // 検証役のビルドを拒否するときに免除する。値付けはゲートが名指しのビルドを値付けするのと同じ —
  // 監査役 1 体、同じスタンプに対するゲート自身の見積もり — で、一定の定数ではない（それは別の
  // ラウンドについての答えになる）。（3B の計画ではオーケストレーターは `--all-chunks` で再ビルドし、
  // チャンクごとに監査役 1 体で値付けされる — 広くなるのは実行中の窓の中だけなので、これは FIX を
  // 残す側に倒れる。）尋ねるのは compose 時で、壁時計はその後さらに閉じるだけである。免除するのは
  // そのようなビルド*である* FIX だけ: 再起動の形（`brief-unread`、`findings-unread`）はすでに出力
  // されたプロンプトを再実行するもので、どのゲートも判定しないので、必要なままである。
  const stop = readBudgetStop(planPath);
  const budgetStopped = stop !== null && stop.cause !== 'round-cap';
  const reverseByDesign = budgetStopped && reverse === 'not-built';
  const rebuildRuling = GATED_FIX.has(reverse)
    ? reverseAuditBudgetExhausted(
        env,
        // The FIX says `--round <k>` and k is the orchestrator's to fill
        // in; the estimate turns on it (round k's own stamps are excluded),
        // so price every round the stamps could make it and take the least
        // — the waiver then fires only when the gate would refuse the
        // rebuild whichever round it names.
        // FIX は `--round <k>` と書き、k はオーケストレーターが埋める。見積もりは k に左右される
        // （ラウンド k 自身のスタンプは除外される）ので、スタンプがあり得るすべてのラウンドを
        // 値付けして最小を採る — そうすれば免除は、どのラウンドを名指ししてもゲートが再ビルドを
        // 拒否する場合にだけ発動する。
        cheapestRebuildAdmissionSeconds(planPath, 1, env),
        Date.now(),
        planPath,
        plan,
      )
    : null;
  const rebuildRefused = rebuildRuling !== null;
  const verifyRuling = verifyBudgetExhausted(env, Date.now(), planPath, plan);
  const verifyRefused = verifyRuling !== null;
  // Minutes, like the BUDGET / VERIFY BUDGET lines and the resume note on
  // the same channel — never bare seconds beside them (`wallLeftText`).
  // A repairable reverse-audit gap only at high: medium is complete without it.
  // 同じ経路の BUDGET / VERIFY BUDGET 行や再開の注記と同様に分単位で表す — その横に秒をそのまま
  // 並べない（`wallLeftText`）。
  // 修復可能な逆監査の欠落は high のときだけ: medium はそれなしで完結している。
  // 【補足】上の「分単位」の注記は、下の waived メッセージで使う wallLeftText()/minutesText() に関するもの。
  const reverseGap =
    !balancedMedium &&
    !focusedNavigation &&
    !reverseByDesign &&
    reverse !== 'ok';
  if (reverseGap && !rebuildRefused) {
    // The fix template carries `--plan <plan>`; a literal `<plan>` pasted into a
    // POSIX shell parses as input redirection, so the one repair round Step 6
    // prescribes could never run. This function is handed the real path.
    // 修復のテンプレートは `--plan <plan>` を含む。文字どおりの `<plan>` を POSIX シェルに貼り
    // 付けると入力リダイレクトとして解釈され、Step 6 が指示する唯一の修復ラウンドが決して実行
    // できない。この関数には本物のパスが渡されるので置き換える。
    remediation.push(
      `reverse audit: ${REVERSE_AUDIT_GAP[reverse].fix.replace(
        '--plan <plan>',
        () => `--plan ${shellQuotePath(planPath)}`,
      )}`,
    );
  } else if (reverseGap && rebuildRuling !== null) {
    // Withheld, and said so: a gap with no FIX beside it would otherwise
    // read as an oversight, and an orchestrator might build the round by
    // hand — the exact build the gate would refuse (exit 4).
    // 保留し、そう伝える: 横に FIX のない欠落は見落としのように読まれ、オーケストレーターが
    // ラウンドを手でビルドしかねない — まさにゲートが拒否する（終了コード 4）ビルドである。
    waived.push(
      `reverse audit: the rebuild FIX is withheld — the plan's wall can no ` +
        `longer admit that build (${wallLeftText(rebuildRuling.remainingSeconds)}, ` +
        `under the ${minutesText(rebuildRuling.reserveSeconds)}-minute reserve ` +
        `plus at least the ${minutesText(rebuildRuling.expectedRoundSeconds)}` +
        `-minute round estimate — the least any round could be priced at); ` +
        `the gap still posts, and the round builder would refuse the build ` +
        `(exit 4), so do not attempt it`,
    );
  }

  // Step 4: verify. Required when the review posts a finding a verifier rules on —
  // an unverified finding must not become a public blocker (the false "this PR now
  // leaks tokens" Critical is the exact harm). Whether it does is `opts.postsFindings`,
  // decided by the caller: `compose-review` counts the anchored findings and the
  // non-deterministic body Criticals, and excludes deterministic `[build]`/`[test]`
  // findings, which are pre-confirmed and skip verification by design. A review that
  // confirmed nothing has nothing to verify.
  // Step 4: 検証。レビューが検証役の判定する指摘を投稿する場合に必須 — 未検証の指摘を公開の
  // ブロッカーにしてはならない（「この PR はトークンを漏らすようになった」という誤った Critical が
  // まさにその害である）。投稿するかどうかは呼び出し側が決める `opts.postsFindings`: `compose-review`
  // はアンカー付きの指摘と非決定的な本文の Critical を数え、決定的な `[build]`/`[test]` の指摘
  // （確認済みで、設計上検証を飛ばす）は除外する。何も確認しなかったレビューには検証するものがない。
  let unverifiedFindings = false;
  let verify: Delivery | null = null;
  if (opts.postsFindings) {
    // The whole key family: `verify--<digest>` per shard (the record carries
    // the findings-file pointer, and `deliveryOf` now also requires the agent
    // to have read that file, so a launch that dropped the read matches
    // nothing), plus the bare legacy key. Floor of one, as documented.
    // キーの系列全体: シャードごとの `verify--<digest>`（記録は指摘ファイルのポインタを持ち、
    // `deliveryOf` は今やエージェントがそのファイルを読んだことも要求するので、読み取りを落とした
    // 起動は何にも一致しない）と、旧来の素のキー。文書どおり最低条件は 1。
    const verifyKeys = [...built.keys()].filter(
      (k) => k === 'verify' || k.startsWith('verify--'),
    );
    verify = bestDelivery(currentDigestKeys(planPath, verifyKeys));
    if (verify !== 'ok') {
      unverifiedFindings = true;
      if (verifyRefused && GATED_FIX.has(verify)) {
        waived.push(
          `verification: the rebuild FIX is withheld — the plan's wall is ` +
            `at or under the compose floor (${wallLeftText(verifyRuling.remainingSeconds)}, ` +
            `floor ${minutesPhrase(verifyRuling.composeFloorSeconds)}), so the verify ` +
            `builder would refuse the shard (exit 4); the findings post ` +
            `unverified and cap the verdict, so do not attempt it`,
        );
      } else {
        remediation.push(
          `verification: ${VERIFY_GAP[verify].fix.replace(
            '--plan <plan>',
            // A function replacer: a plain string gives `$&`/`$\`` special
            // meaning, and a path is not a place for replacement patterns.
            // 関数による置換にする: 文字列を渡すと `$&` や `$\`` が特別な意味を持ち、パスは置換
            // パターンを書く場所ではないから。
            () => `--plan ${shellQuotePath(planPath)}`,
          )}`,
        );
      }
    }
  }

  // The gaps, after both shapes are known: both steps failing the SAME way is
  // one sentence with two subjects (see COMBINED_STEP45_GAP); anything else
  // keeps its own precise text. The remediation above stays per-role either
  // way — the two rebuild commands differ, and the combined sentence lands in
  // the posted body while the fixes land on stderr.
  // 欠落は両方の形が分かった後で作る: 両段階が*同じ*形で失敗していれば主語が 2 つの 1 文
  // （COMBINED_STEP45_GAP を参照）、それ以外はそれぞれの正確な文面を保つ。上の修復はどちらでも
  // 役割ごとのまま — 2 つの再ビルドコマンドは異なり、まとめた文は投稿本文に、修復は stderr に出る。
  if (reverseGap && verify !== null && verify === reverse) {
    gaps.push({
      subject: 'verification and reverse audit',
      reason: COMBINED_STEP45_GAP[reverse].en,
      subjectZh: '验证与反向审计',
      reasonZh: COMBINED_STEP45_GAP[reverse].zh,
    });
  } else {
    if (reverseGap) {
      gaps.push({
        subject: 'reverse audit',
        reason: REVERSE_AUDIT_GAP[reverse].gap,
        subjectZh: '反向审计',
        reasonZh: REVERSE_AUDIT_GAP[reverse].gapZh,
      });
    }
    if (verify !== null && verify !== 'ok') {
      gaps.push({
        subject: 'verification',
        reason: VERIFY_GAP[verify].gap,
        subjectZh: '验证',
        reasonZh: VERIFY_GAP[verify].gapZh,
      });
    }
  }
  // Medium discloses the reverse audit as a by-design omission — no FIX line
  // (above), honest wording here — and lets it stand as the one coverage entry
  // that caps a clean medium verdict at Comment, which is exactly what the tier
  // promises. A medium review is complete without the second look; it simply does
  // not certify the diff the way a high review does.
  // medium は逆監査を設計上の省略として開示する — FIX 行はなし（上）、ここでは正直な文面 — そして
  // それを、きれいな medium の判定を Comment に上限付けする唯一の網羅エントリとして残す。それこそ
  // この段階が約束することである。medium のレビューは 2 度目の目なしで完結しており、high の
  // レビューのように差分を認定しないだけである。
  if (balancedMedium) {
    gaps.push({
      subject: 'reverse audit',
      reason:
        'not run — the balanced (medium) tier skips the second-look pass, so ' +
        'this verdict is capped at Comment rather than Approve',
      subjectZh: '反向审计',
      reasonZh:
        '未运行——均衡（medium）档跳过二次审查步骤，因此本次判定上限为 Comment，不会 Approve',
    });
  }

  if (focusedNavigation) {
    // Name what did NOT run: the renderer prefixes "Not reviewed: " to the
    // subject, so naming the profile here would publish the inverted claim
    // "Not reviewed: focused navigation review" — the review that ran.
    // 実行*されなかった*ものを名指しする: 表示側は subject に "Not reviewed: " を前置するので、ここで
    // プロファイル名を書くと "Not reviewed: focused navigation review"（実際に実行されたレビュー）
    // という逆の主張を公開してしまう。
    // 【補足】focusedNavigation は lib/docs-nav-profile.ts の DOCS_NAV_PROFILE が適用された計画。
    gaps.push({
      subject: 'the full review and reverse audit',
      reason:
        'this pass was limited to the static navigation change; findings required independent verification, so it cannot certify Approve',
      subjectZh: '完整审查与反向审计',
      reasonZh:
        '本次仅覆盖静态导航改动，发现仍需独立验证，因此无法认证 Approve',
    });
  }
  return {
    ok: gaps.length === 0,
    gaps,
    remediation,
    waived,
    unverifiedFindings,
  };
}

// 【補足】transcripts.ts のエラークラスを再エクスポートし、呼び出し側（check-coverage.ts 等）が
// このモジュールだけを import すれば「トランスクリプトが読めない」失敗を判別できるようにする。
export { TranscriptsUnavailableError };
