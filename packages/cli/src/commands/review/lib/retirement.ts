/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Per-chunk retirement for the Step 5 reverse-audit loop.
//
// On a 3B plan the loop launches one auditor PER CHUNK PER ROUND, up to five
// rounds. Measured on a real run (6 chunks × 5 rounds = 30 auditors, ~95
// minutes): chunks 3 and 6 came back dry in ALL five rounds, while chunks 1,
// 2 and 4 yielded in most of them. The loop's convergence rule is
// round-global — two consecutive dry ROUNDS — so one hot territory keeps
// every cold one under audit for the whole run: auditor after auditor
// re-walking code that has twice produced a substantive all-clear, on
// exactly the large reviews where the rounds they pad push the loop into the
// budget gate.
//
// So from round 3 on the schedule becomes per-chunk. A chunk whose two most
// recent audits are both substantive dry receipts is RETIRED: instead of an
// auditor every round it gets a cold check on alternating rounds, and a cold
// check that yields puts it straight back on the every-round schedule.
// Rounds 1 and 2 always fan out to every chunk — they are what establishes
// each chunk's record.
//
// The history this is read from is the same pair of artifacts every delivery
// check trusts: the prompts this CLI recorded itself building (keyed
// `reverse-audit--chunk-<n>--round-<k>--<digest>`) and the harness's own
// transcripts of the agents launched with them. Nothing the orchestrator
// writes can retire a chunk — a schedule the subject of the checks could edit
// is a schedule that retires whatever chunk is inconvenient to audit. Past
// that pairing, a launch is read only for what keeps a chunk under audit
// (#10136 R25-1): the blocks it names or ran, its session and when it returned,
// and — for a launch that certifies nothing — the yield it filed.
//
// Everything here fails toward auditing, chunk by chunk: no transcripts, no
// matching transcript, a whiffed receipt, an unclassifiable return — each
// reads as "not dry", and a chunk that cannot prove itself cold stays hot.
// The failure mode of a bug in this file is the old behaviour (audit every
// territory every round), never a skipped one. Since #9206 the failure is
// also not SILENT: a chunk whose two most recent audits neither retired it
// nor proved it hot carries a `diagnostics` line naming the bar each round
// fell at, so a never-retiring loop is diagnosable from the round's own
// output instead of from evidence cleanup was about to destroy.
//
// 日本語
// ステップ 5 の逆監査（reverse-audit）ループにおける、チャンク単位の「引退（retirement）」。
//
// 3B の計画では、ループは「チャンクごと・ラウンドごと」に監査担当を 1 人起動し、最大 5 ラウンド回す。
// 実際の実行での計測（6 チャンク × 5 ラウンド = 監査担当 30 人、約 95 分）では、チャンク 3 と 6 は 5 ラウンドすべてで
// 何も見つからず（dry）、チャンク 1、2、4 はほとんどのラウンドで指摘を出した。ループの収束規則はラウンド全体単位
// （2 ラウンド連続で何も見つからない）なので、1 つの「熱い」テリトリーがあるとすべての「冷えた」テリトリーが実行全体を通して
// 監査され続ける。既に 2 度、中身のある「問題なし」を出したコードを監査担当が次々に読み直し、しかもそれが起きるのは、
// 水増しされたラウンドがループを予算ゲートに押し込む大規模レビューでこそである。
//
// そこでラウンド 3 以降はチャンク単位のスケジュールにする。直近 2 回の監査がどちらも中身のある dry の受領文（receipt）だった
// チャンクは「引退」する: 毎ラウンド監査担当を付ける代わりに、1 ラウンドおきに「冷えた確認（cold check）」を受け、
// その確認で指摘が出れば、すぐに毎ラウンドのスケジュールに戻る。ラウンド 1 と 2 は常に全チャンクに展開する。
// それが各チャンクの実績を作るからである。
//
// 判断の材料となる履歴は、すべての配送確認が信頼するのと同じ成果物の組である: この CLI 自身が作成時に記録したプロンプト
// （キーは `reverse-audit--chunk-<n>--round-<k>--<digest>`）と、それを使って起動したエージェントについてハーネス自身が残すトランスクリプト。
// 取りまとめ役（orchestrator）が書くものではチャンクを引退させられない。確認される側が編集できるスケジュールは、
// 監査されると都合の悪いチャンクを何でも引退させるスケジュールになってしまう。この対応付けを越えた部分では、起動（launch）は
// チャンクを監査下に留める情報についてだけ読む（#10136 R25-1）: 起動が指名した、または実行したブロック、そのセッションと戻った時刻、
// そして何も認証しない起動については、提出した成果（yield）。
//
// ここではすべてがチャンクごとに「監査する」側へ倒れる: トランスクリプトがない、対応するトランスクリプトがない、受領文が空振り、
// 分類できない戻り値。どれも「dry ではない」と読み、自分が冷えていることを証明できないチャンクは熱いまま残る。
// このファイルにバグがあったときの失敗の仕方は、旧来の動作（すべてのテリトリーを毎ラウンド監査）であり、監査の省略では決してない。
// #9206 以降は失敗が「黙ったまま」でもない: 直近 2 回の監査で引退も熱い判定もされなかったチャンクには、各ラウンドがどの基準で
// 落ちたかを示す diagnostics 行が付く。そのため、いつまでも引退しないループを、後片付けで消される証拠ではなく、ラウンド自身の出力から診断できる。
//
// 【補足】このファイルの役割: 逆監査ループの各ラウンドで「どのチャンクに監査担当を起動するか」を決めるスケジューラー
// （主な公開関数は scheduleReverseAuditRound()。結果の型は RoundSchedule）。判定の材料は prompt-record.ts が記録したプロンプトと
// transcripts.ts が読むエージェントの実行記録で、各監査の戻り値を yielded / dry / unknown に分類する。
// 用語: チャンク（chunk）＝差分を分割した担当範囲（テリトリー）、受領文（receipt）＝「問題なし — 何をどう見直したか」という
// 決まった形式の dry 応答、引退（retired）＝毎ラウンドの監査を外し 1 ラウンドおきの確認だけにした状態。
// 安全設計の要点は「判定できなければ必ず監査を続ける（fail toward auditing）」。

import { readFileSync, statSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { readRunTranscripts, type AgentRecord } from './transcripts.js';
import { REVERSE_AUDIT_EXAMPLE_RECEIPT } from './agent-briefs.js';
import { readFindingsPointer } from './certification.js';
import {
  INLINE_LAYER_WALKED_RE,
  LAYER_RECEIPT_LINE_RE,
} from './audit-layers.js';
import {
  deliveredVerbatimLines,
  findingsFilePath,
  findingsPointerOf,
  flattenPrompt,
  promptLines,
  promptRecordDir,
  readRecordedPrompts,
  recordedPromptPath,
} from './prompt-record.js';
import { stripBudgetGapLines, INLINE_BUDGET_GAP_RE } from './budget.js';

/** What one prior audit of one chunk provably produced. （あるチャンクに対する過去の 1 回の監査が、証明可能な形で何を生んだか。） */
export type AuditOutcome = 'yielded' | 'dry' | 'unknown';
// 【補足】yielded ＝指摘を出した、dry ＝中身のある「問題なし」受領文を返した、unknown ＝どちらとも証明できない（監査継続側に倒す）。

/**
 * Why an audit that could have certified a chunk cold did not — the bar it
 * failed, named. #9206: a loop whose cold chunks never retired ran five
 * rounds to the cap without ONE word of why, because every refusal below
 * landed in the same silent `unknown`; the evidence was then cleaned up
 * unread. Failing toward auditing stays right — a chunk that cannot prove
 * itself cold stays hot — but the failure must say its name on the round's
 * own output, where the reader can act on it.
 *
 * 日本語
 * チャンクを冷えていると認証できたはずの監査が、そうならなかった理由（落ちた基準の名前）。
 * #9206: 冷えたチャンクが一度も引退しないループが、理由を一言も出さずに上限の 5 ラウンドまで回った。
 * 下の拒否理由がすべて同じ無言の unknown に落ちていたためで、証拠はその後読まれないまま片付けられた。
 * 監査側へ倒すのは正しいまま（冷えていると証明できないチャンクは熱いまま）だが、失敗は読者が対処できるよう、
 * ラウンド自身の出力でその名前を告げなければならない。
 *
 * 【補足】文字列リテラルのユニオン型で、各値がそのまま診断メッセージとして出力される。
 */
export type CertificationFailure =
  | 'no matching transcript'
  | 'launch matched multiple records'
  | 'auditor never returned'
  | 'no successful tool calls'
  | 'no read of the diff'
  | 'territory read missing'
  | 'receipt not matched'
  | 'receipt not alone'
  | 'receipt lead contradicts the phrase'
  | 'receipt clause restates the all-clear'
  | 'receipt clause contradicts the phrase'
  | 'receipt clause names no walk'
  | 'receipt clause too thin'
  | 'findings list unread'
  | 'launch not paired with the record of its block'
  | 'launch named several blocks';

/** One transcript's classified return, with the failed bar when not dry. （1 つのトランスクリプトの分類結果。dry でなければ落ちた基準を伴う。） */
interface Classification {
  outcome: AuditOutcome;
  /** Defined exactly when `outcome` is `unknown`. （outcome が unknown のときに限り値を持つ。） */
  failure: CertificationFailure | null;
  /**
   * Defined exactly when `outcome` is `yielded`: the first filed finding's
   * file — the entry a later launch's findings list must carry to prove
   * the merge between them ran (#10136 R26-1's partial-merge witness).
   *
   * 日本語
   * outcome が yielded のときに限り値を持つ: 最初に提出された指摘のファイル。
   * 後の起動の指摘一覧がこの項目を含んでいれば、その間のマージが実行された証拠になる（#10136 R26-1 の部分マージの証人）。
   */
  filedFile?: string;
}

/** A retired chunk skipped this round, with the receipts that earned it. （このラウンドで省略された引退済みチャンクと、引退の根拠になった受領文。） */
export interface RetiredChunk {
  chunkId: number;
  /** The two most recent audit rounds — both substantive dry receipts. （直近 2 回の監査ラウンド。どちらも中身のある dry 受領文。） */
  dryRounds: [number, number];
  /** The next round whose parity puts the chunk back under audit. （偶奇によってチャンクが再び監査対象になる次のラウンド。） */
  nextColdCheck: number;
}

// 【補足】scheduleReverseAuditRound() の戻り値。このラウンドで起動すべきチャンク（due）と、省いたチャンク・その理由をまとめる。
export interface RoundSchedule {
  /** Chunk ids to build this round, in the order the caller gave them. （このラウンドで作成するチャンク ID。呼び出し側が与えた順序のまま。） */
  due: number[];
  /** The subset of `due` that is a retired chunk's alternating cold check. （due のうち、引退済みチャンクの 1 ラウンドおきの冷えた確認に当たるもの。） */
  coldChecks: number[];
  /** Retired chunks NOT due this round — the retirement note names these. （このラウンドの対象外の引退済みチャンク。引退の注記はこれらを挙げる。） */
  skipped: RetiredChunk[];
  /**
   * Chunks the fix-audit posture narrowed out of the wave (#10104): not a delta
   * territory, and the most recent LAUNCH on record is provably dry — every
   * member of every round in it certified dry. A launch is one round, except
   * the convergence pair: rounds 1 and 2 are built together against one
   * findings list, so a dry pair member cannot have seen what its partner filed
   * (#10136 R17-1, R20-2). Every earlier launch's findings entered the list
   * before the latest launch was built — the loop merges before every round
   * build — unless the latest launch ran on the very list bytes of an earlier
   * round with a member not certified dry, which says the merge never ran, or
   * unless some return on record that was not dry (a launch that certified
   * nothing, or left no record, included) does not share one stamped session
   * with every dry receipt of the latest launch — across a resume only
   * `recover-findings` could have carried it onto the list — or unless such a
   * return was written after the latest launch's first record was built, so
   * that launch's list cannot carry it. A block a launch names but did not pair
   * with — its record lost, or the delivery altered — still counts in its
   * round: named through the brief the launch points at or the rest of the
   * block it delivered, or through the brief its agent opened, which a launch
   * that paired with some record counts only for a block whose record no launch
   * paired with, and that launch then certifies nothing (#10136 R25-1). Unlike
   * a retired chunk, a narrowed one gets no alternating cold check: on a
   * critical-posture round the wave re-launches the delta territories under the
   * ordinary retirement rules and every non-delta chunk the previous waves
   * could not certify dry. The note disclosing the narrowing IS this list.
   * Empty whenever the caller passed no narrowing context.
   *
   * 日本語
   * 修正監査（fix-audit）姿勢がウェーブから外したチャンク（#10104）: 差分（delta）のテリトリーではなく、記録上の最新の起動（LAUNCH）が
   * 証明可能に dry、つまりその起動に含まれる全ラウンドの全メンバーが dry と認証されたもの。起動は通常 1 ラウンドだが、
   * 収束ペアは例外: ラウンド 1 と 2 は 1 つの指摘一覧に対して同時に作られるので、dry のペアメンバーは相方が提出したものを見ていない
   * （#10136 R17-1、R20-2）。それ以前の起動の指摘は、最新の起動が作られる前に一覧へ入っている（ループは各ラウンドの作成前にマージする）。
   * ただし次の場合は除く: 最新の起動が、dry と認証されていないメンバーを含む過去のラウンドとまったく同じ一覧のバイト列で実行された
   * （マージが実行されなかったことを示す）。または、記録上の dry でない戻り値（何も認証しなかった起動や記録のない起動も含む）が、
   * 最新の起動のすべての dry 受領文と共通のスタンプ付きセッションを持たない（再開をまたぐと、それを一覧に運べたのは recover-findings だけ）。
   * または、そのような戻り値が最新の起動の最初の記録の作成後に書かれた（その起動の一覧はそれを含み得ない）。
   * 起動が指名したが対応付けられなかったブロック（記録が失われた、または配送内容が改変された）も、そのラウンドに数える:
   * 起動が指す指示書やそれが配送したブロックの残りを通じて、またはエージェントが開いた指示書を通じて指名されたもの。後者は、
   * 何らかの記録と対応付いた起動については「どの起動とも対応付かなかった記録のブロック」にだけ数え、その起動は何も認証しない（#10136 R25-1）。
   * 引退済みチャンクと違い、外されたチャンクには 1 ラウンドおきの冷えた確認はない: critical 姿勢のラウンドでは、ウェーブは delta の
   * テリトリーを通常の引退規則で再起動し、以前のウェーブが dry と認証できなかった delta 以外のチャンクもすべて再起動する。
   * 外したことを開示する注記はこの一覧そのものである。呼び出し側が絞り込みの文脈を渡さなかった場合は常に空。
   */
  narrowed: Array<{ chunkId: number; dryRound: number }>;
  /**
   * No chunk is due: retired chunks are between cold checks, posture-narrowed
   * chunks have left the wave (#10104 — on a fix-audit round a non-delta
   * chunk converges on its single dry launch), and the audit has converged.
   *
   * 日本語
   * 期限の来たチャンクがない状態: 引退済みチャンクは冷えた確認の合間にあり、姿勢で外されたチャンクはウェーブを離れ
   * （#10104 — 修正監査ラウンドでは delta 以外のチャンクは 1 回の dry 起動で収束する）、監査は収束している。
   */
  converged: boolean;
  /**
   * One line per chunk whose two most recent audits are NEITHER dry enough
   * to retire NOR hot with a yield — the certification failures, named per
   * round, that leave it under audit (#9206). Empty when every chunk is
   * retired, yielded, or still establishing its record. The caller prints
   * these on STDERR; stdout is the deliverable the orchestrator pastes.
   *
   * 日本語
   * 直近 2 回の監査が「引退できるほど dry」でも「指摘ありで熱い」でもないチャンクごとに 1 行。
   * そのチャンクを監査下に留めている認証の失敗を、ラウンドごとに名指しする（#9206）。すべてのチャンクが引退済み、
   * 指摘あり、または実績を作っている途中なら空。呼び出し側はこれを標準エラー（STDERR）に出す。標準出力は取りまとめ役が
   * 貼り付ける成果物だからである。
   */
  diagnostics: string[];
}

/**
 * The round part of a per-chunk reverse-audit record key, as `runAllChunks`
 * and the single-chunk rebuild path both spell it. The digest tail is matched
 * loosely on purpose: its width is the digest function's business, and a key
 * this regex misses is merely history this module cannot see — fail-open.
 *
 * 日本語
 * チャンクごとの逆監査記録キーのうちラウンドの部分。runAllChunks と単一チャンクの再作成経路の両方がこの綴りを使う。
 * ダイジェストの末尾は意図的に緩く照合する: その桁数はダイジェスト関数の都合であり、この正規表現が拾えないキーは、
 * このモジュールから見えない履歴にすぎない（fail-open）。
 *
 * 【補足】キーの例: `reverse-audit--chunk-3--round-2--9f8e7d6c`。キャプチャ 1 = チャンク番号、2 = ラウンド番号、3 = ダイジェスト。
 */
const RECORD_KEY_RE = /^reverse-audit--chunk-(\d+)--round-(\d+)--([0-9a-f]+)$/;

/**
 * Every launch the builder emits for this loop carries the literal role id —
 * the identity line and the brief path both spell it, whitespace-free, so no
 * re-wrap can hide it — and each record's own lines carry it too, so a
 * transcript that could verbatim-match any record must contain it, and so does
 * the call that opened a block's brief, whose path spells it. That makes it a
 * sound cheap cut over the transcripts before the pairing walk.
 *
 * 日本語
 * ビルダーがこのループ用に出す起動はすべて、役割 ID の文字列そのものを含む。身元を示す行と指示書のパスの両方がそれを空白なしで
 * 綴るので、折り返しで隠れることはない。各記録の行もそれを含むため、どの記録と逐語一致し得るトランスクリプトも必ずそれを含み、
 * ブロックの指示書を開いた呼び出しもそのパスがそれを綴る。そのため、対応付けの走査の前にトランスクリプトを安価かつ健全に絞り込める。
 */
const REVERSE_AUDIT_MARKER = 'reverse-audit';

/**
 * The diff lines a record's prompt points its chunk at, 1-based and
 * inclusive. Every per-chunk launch this CLI builds bakes exactly one
 * `read_file(file_path="…", offset=N, limit=M)` aimed at the diff; the dry
 * bar compares what the transcript actually read against it. Empty when the
 * prompt bakes no read, where the bar falls back to "opened the diff at
 * all" — a shape this module's own records never have.
 *
 * The scan is bound to the diff's own path because the prompt carries other
 * `read_file` lines — the brief, the findings list file — and prose quoting
 * ANY `offset=N, limit=M` pair (a read_file call under discussion, this very
 * file in a diff) would otherwise inject its range into the territory. When
 * the findings list was folded into the prompt verbatim it did exactly that:
 * `openedTheTerritory` passes on ANY overlap with ANY range, so an injected
 * range can only WIDEN the bar — an auditor whose only diff read was lines
 * 1-50 would retire a chunk whose territory is 1001-1200 the moment a
 * finding quoted `offset=0, limit=50` — the same range-blind hole the
 * territory check exists to close, reopened by honest findings. Only a read
 * aimed at the diff is territory. An unknown diff path reads as no
 * territory: the transcripts side then marks no call a diff read, every
 * transcript classifies `unknown`, and no chunk retires — the territory is
 * never consulted.
 *
 * 日本語
 * 記録のプロンプトがチャンクに向けて指す差分の行範囲（1 始まり、両端を含む）。この CLI が作るチャンクごとの起動にはどれも、
 * 差分を対象とする `read_file(file_path="…", offset=N, limit=M)` がちょうど 1 つ埋め込まれており、dry の基準はトランスクリプトが
 * 実際に読んだ範囲をそれと比較する。プロンプトに読み取りが埋め込まれていなければ空で、その場合の基準は「差分を開いたかどうか」に
 * 後退する（このモジュール自身の記録ではあり得ない形）。
 *
 * 走査を差分自身のパスに限定するのは、プロンプトには他の read_file 行（指示書、指摘一覧ファイル）もあり、
 * 任意の `offset=N, limit=M` を引用する文章（議論中の read_file 呼び出しや、差分中のこのファイル自身）が、さもなければ
 * その範囲をテリトリーに紛れ込ませるからである。指摘一覧をプロンプトに逐語で埋め込んでいた頃は、まさにそうなっていた:
 * openedTheTerritory はどの範囲とでも少しでも重なれば合格にするので、紛れ込んだ範囲は基準を「広げる」ことしかできない。
 * 差分の 1-50 行しか読まなかった監査担当が、テリトリーが 1001-1200 のチャンクを、ある指摘が `offset=0, limit=50` を引用した瞬間に
 * 引退させてしまう。テリトリー確認が塞ぐための「範囲を見ない」穴が、正直な指摘によって再び開くことになる。
 * 差分を対象とする読み取りだけがテリトリーである。差分のパスが不明なら、テリトリーなしと読む: トランスクリプト側はどの呼び出しも
 * 差分の読み取りとみなさず、すべてのトランスクリプトが unknown に分類され、どのチャンクも引退しない（テリトリーは参照されない）。
 *
 * 【補足】例: `read_file(file_path="/tmp/x.diff", offset=100, limit=50)` → [101, 150]。offset は 0 始まりなので +1 して 1 始まりに直す。
 */
export function bakedRanges(
  prompt: string,
  diffPath: string | undefined,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  if (diffPath === undefined) return out;
  for (const m of prompt.matchAll(
    /read_file\(\s*file_path="([^"]*)",\s*offset=(\d+),\s*limit=(\d+)/gi,
  )) {
    if (m[1] !== diffPath) continue;
    const offset = Number(m[2]);
    const limit = Number(m[3]);
    if (limit > 0) out.push([offset + 1, offset + limit]);
  }
  return out;
}

/** A finding's file line — the shape `FINDING_FORMAT` asks every role for. （指摘のファイル行。FINDING_FORMAT がすべての役割に求める形。） */
const FILE_LINE_RE = /\*\*File:\*\*\s*([^\n]*)/g;

/**
 * The other half of a filed finding. A `**File:**` line alone is not proof
 * the auditor FILED anything: the auditor was launched against a cumulative
 * findings list (a `.findings.md` file its prompt points at), and an auditor
 * explaining "already covered, not re-reporting" can echo an entry's file
 * line into its return. Every finding actually filed carries the full block
 * the format mandates — severity included — so the pair is what
 * distinguishes a report from a bare file-line echo; a quotation of a WHOLE
 * entry is caught in `classifyReturn`, where the list is on hand. Misreading
 * an echo as `yielded` is cost, not corruption (the chunk just stays hot),
 * but it is exactly the cost this module exists to stop paying.
 *
 * 日本語
 * 提出された指摘のもう半分。`**File:**` 行だけでは、監査担当が何かを「提出した」証拠にならない: 監査担当は累積の指摘一覧
 * （プロンプトが指す `.findings.md` ファイル）を渡されて起動しており、「既に報告済みなので再報告しない」と説明する際に、
 * 項目のファイル行を戻り値に引用し得る。実際に提出された指摘はすべて、形式が定める完全なブロック（重大度を含む）を持つので、
 * この組こそが報告と単なるファイル行の引用を区別する。項目「全体」の引用は、一覧が手元にある classifyReturn で検出する。
 * 引用を yielded と読み違えても損失は費用だけで破損ではない（チャンクが熱いまま残る）が、それこそこのモジュールが払うのをやめさせるための費用である。
 */
const SEVERITY_LINE_RE = /\*\*Severity:\*\*/;

/**
 * The no-issues receipt, read as the one FORM the reverse-audit brief
 * mandates for a dry return (#9213 on #9206): the phrase LEADS the return,
 * a separator opens the clause, and the clause — the rest of that line —
 * names what was re-examined. A dry return carries NOTHING else: any prose
 * before the phrase or after the receipt's line — the brief's other
 * mandated line forms, `Budget gap:` and `Layer walked:`, stripped first —
 * is not the form, reads `unknown`, and the chunk stays under audit. The
 * form is the structural half of the polarity guard: prose has no last
 * hedge, so no enumeration of hedges closes, and a return that is not
 * exactly the receipt cannot certify, whatever it says. Within the form,
 * the clause still carries a marker test, a walk test and the substance
 * floor below.
 *
 * A bare "No issues found." — the text 23 real whiffing agents returned —
 * matches the form and fails the clause checks: specific-sounding brevity
 * is not evidence of a walk. Auditors narrate in the review's output
 * language (`未发现问题` is the phrasing compose-review itself ships), so
 * the phrase accepts the zh forms beside the English ones.
 *
 * The separator admits an em/en dash anywhere (`——` doubled included), a
 * colon in either width, an ASCII hyphen only when it stands alone —
 * space-led or doubled — so the dash inside `retry-cap` never opens a
 * clause mid-word, and sentence punctuation in either width: a run whose
 * cold chunks returned `No new issues were found. Re-walked …` (period)
 * and `未发现新问题，重新走查了…` (full-width comma) never retired one of
 * them while the stop sat outside the class (#9206's widening). The
 * anchor does the quoting guard's old work — a quotation of the phrase is
 * never the LEAD, so `I cannot write "No new issues were found." …` opens
 * no clause — and it closes every hedge BEFORE the phrase the line-scoped
 * domain never saw: such prose is not the form. Opening emphasis may lead
 * (`**No issues found** — …`) in the same `**File:**` idiom the pipeline
 * writes in. The filler between phrase and separator (`were found`, a
 * parenthesised scope) is capped and word-only apart from parentheses:
 * other markdown in between is a new sentence, not this receipt.
 *
 * 日本語
 * 「問題なし」の受領文。逆監査の指示書が dry の戻り値に求める唯一の「形式」として読む（#9206 に対する #9213）:
 * 定型句が戻り値の先頭に来て、区切り記号が節を開き、その節（その行の残り）が何を見直したかを述べる。
 * dry の戻り値はそれ以外を何も含まない: 定型句の前や受領文の行の後の文章は（指示書が定める他の行形式、`Budget gap:` と
 * `Layer walked:` を先に除いた上で）形式に合わず、unknown と読み、チャンクは監査下に残る。この形式は極性ガード（polarity guard）の
 * 構造的な半分である: 文章には「最後の言い逃れ」がなく、言い逃れを列挙し尽くすことはできない。受領文とぴったり一致しない戻り値は、
 * 何を書いていても認証できない。形式の中では、節はさらに下のマーカー検査、走査検査、中身の下限を受ける。
 *
 * 単なる "No issues found."（空振りした実際のエージェント 23 件が返した文）は形式には合うが、節の検査で落ちる:
 * 具体的に聞こえる簡潔さは走査の証拠ではない。監査担当はレビューの出力言語で書く（compose-review 自身が出す言い回しは `未发现问题`）
 * ので、定型句は英語に加えて中国語の形も受け付ける。
 *
 * 区切り記号として認めるのは、em/en ダッシュ（二重の `——` を含む、どこでも）、全角・半角のコロン、単独で立つ ASCII ハイフン
 * （前に空白があるか二重のもの。`retry-cap` 中のハイフンで語の途中から節が始まらないように）、そして全角・半角の文末記号。
 * 冷えたチャンクが `No new issues were found. Re-walked …`（ピリオド）や `未发现新问题，重新走查了…`（全角読点）を返した実行では、
 * その記号が区切りの集合に入っていなかったため一度も引退しなかった（#9206 での拡張）。先頭への固定（アンカー）が、以前の引用ガードの
 * 仕事を担う: 定型句の引用は決して先頭（LEAD）にならないので、`I cannot write "No new issues were found." …` は節を開かない。
 * さらに、行単位の判定が見なかった「定型句より前の」言い逃れをすべて塞ぐ: そのような文章は形式ではない。
 * 先頭に強調記号を置くことはできる（`**No issues found** — …`）。パイプラインが書く `**File:**` と同じ書き方である。
 * 定型句と区切りの間の埋め草（`were found`、括弧付きの範囲）は長さに上限があり、括弧以外は単語文字だけ:
 * 間に他の markdown があれば、それはこの受領文ではなく新しい文である。
 */
const DRY_RECEIPT_EN = '\\bno (?:new )?(?:issues?|findings?|gaps?)';
const DRY_RECEIPT_ZH =
  '|未发现(?:新的?)?(?:问题|发现)' +
  '|无新的?(?:问题|发现)' +
  '|没有(?:发现)?(?:新的?)?问题';
// 【補足】DRY_RECEIPT_EN / DRY_RECEIPT_ZH は RegExp の元になる「文字列」。new RegExp() に渡すため `\\b` のようにバックスラッシュを二重にしている。
// ZH 側は先頭が `|` で、EN 側の直後に連結して選択肢（alternation）になる。

/**
 * The matcher's phrase: the EN alternative carries the filler between
 * phrase and separator (`were found`, `(chunk 13)`); the zh ones do not.
 *
 * 日本語
 * 照合に使う定型句: 英語の選択肢は定型句と区切りの間の埋め草（`were found`、`(chunk 13)`）を含み、中国語の選択肢は含まない。
 */
const DRY_RECEIPT_PHRASE =
  '(?:' + DRY_RECEIPT_EN + '[ \\w()]{0,32}' + DRY_RECEIPT_ZH + ')';

/**
 * Closing emphasis/quotation that may sit between the phrase and the stop.
 * Every whitespace element here is LINE-BOUND (`[ \t]`, never `\s`): a
 * `\s*` matches `\n`, so the matcher itself spanned lines and pulled the
 * clause in from a LATER line — `No issues found —\nre-walked …` matched
 * with the next line as its clause, and the receipt-is-its-line form
 * refused nothing (#9213).
 *
 * 日本語
 * 定型句と区切り（stop）の間に入り得る、閉じの強調記号や引用符。ここでの空白要素はすべて「行内限定」（`[ \t]` で、`\s` は使わない）:
 * `\s*` は `\n` にも一致するため、照合が行をまたぎ、後の行から節を引き込んでいた。`No issues found —\nre-walked …` が次の行を節として
 * 一致し、「受領文はその行だけ」という形式が何も拒否できなかった（#9213）。
 */
const DRY_RECEIPT_TAIL = '[ \\t]*[*_)\\]"”’]*[ \\t]*';

/**
 * The ONE receipt matcher: anchored — prose before the phrase is a form
 * violation, not a receipt lead — with every separator in one class and
 * the clause captured to the END OF THE LINE: the receipt is its line,
 * and prose on any later line is the form's to refuse, not the clause's
 * to judge (#9213). The separator's own whitespace is line-bound for the
 * same reason as the tail's: the ASCII hyphen's "stands alone" rule asks
 * for a space, not any `\s`, and a separator left dangling at a line end
 * opens no clause on the next one.
 *
 * 日本語
 * 唯一の受領文照合器: 先頭に固定する（定型句の前の文章は受領文の先頭ではなく形式違反）。すべての区切りを 1 つの文字クラスにまとめ、
 * 節は「行末まで」を取り込む: 受領文はその行であり、後の行の文章は節が判定するものではなく形式が拒否するものである（#9213）。
 * 区切り自身の空白も末尾部分と同じ理由で行内限定にする: ASCII ハイフンの「単独で立つ」規則が求めるのは任意の `\s` ではなく空白であり、
 * 行末に残った区切りは次の行で節を開かない。
 *
 * 【補足】構成: 行頭の空白と強調記号 → 定型句 → 閉じ記号 → 区切り記号 → 節（キャプチャグループ 1）。'i' は大文字小文字を区別しないフラグ。
 */
const DRY_RECEIPT_RE = new RegExp(
  '^[ \\t]*[*_~]*' +
    DRY_RECEIPT_PHRASE +
    DRY_RECEIPT_TAIL +
    '(?:[—–]+|[:：.,;。，；]|--+|-+[ \\t])[ \\t]*' +
    '([^\\n]*)',
  'i',
);

/** CJK ideographs — a zh clause packs its substance into far fewer chars. （CJK の漢字。中国語の節は、はるかに少ない文字数に中身を詰め込む。） */
const CJK_RE = /[一-鿿]/g;

/**
 * The clause the brief's own example receipt leaves AFTER its separator —
 * extracted with the same regex that parses receipts, so the two cannot
 * drift. Empty when the example ever stops matching its own parser, which
 * disables the parrot refusal rather than refuse every clause. The
 * lowercase copy is the parrot compare itself: the example clause starts
 * lowercase because it continues the model receipt mid-sentence, and a
 * parroting auditor opening it as a NEW sentence capitalizes it — no
 * honest clause contains the model clause verbatim in any casing (#9213).
 *
 * 日本語
 * 指示書自身の受領文の例が、区切りの「後」に残す節。受領文の解析と同じ正規表現で抽出するので、両者がずれることはない。
 * 例が自分の解析器に一致しなくなった場合は空になり、すべての節を拒否するのではなく、オウム返しの拒否を無効にする。
 * 小文字版はオウム返しの比較そのものに使う: 例の節は模範の受領文の文中から続くので小文字で始まるが、オウム返しする監査担当が
 * 新しい文として始めると大文字にする。正直な節が、どんな大文字小文字であれ、模範の節をそのまま含むことはない（#9213）。
 *
 * 【補足】`exec(...)?.[1] ?? ''` は「一致しなければ undefined → 空文字列」。モジュール読み込み時に 1 回だけ計算される定数。
 */
const EXAMPLE_RECEIPT_CLAUSE = (
  DRY_RECEIPT_RE.exec(REVERSE_AUDIT_EXAMPLE_RECEIPT)?.[1] ?? ''
).trim();
const EXAMPLE_RECEIPT_CLAUSE_LC = EXAMPLE_RECEIPT_CLAUSE.toLowerCase();

/**
 * The polarity guard's marker vocabulary, one of the clause tests the
 * form leaves standing (#9213 on #9206): a clause carrying ANY negation,
 * incapacity, or omission marker contradicts the all-clear phrase however
 * long and object-named it is (`…found — I was unable to open the
 * generated files` clears every length floor on the admission's own
 * words) and reads `unknown`; a contrast word WITHOUT one contradicts
 * nothing — `…the list already covered them, but I re-verified the
 * readers` is the walk the receipt claims, not a hedge. The vocabulary
 * names the marker families the executed leak probes carried — incapacity
 * (`unable`), omission (`failed`, `skipped`, `unchecked`, `untested`), a
 * shallow walk (`skimmed`), zh bare-不 (`打不开`) and 跳过 — with 不过
 * exempted as the pinned innocuous connective.
 *
 * The marker list is BARE on purpose (#9272): an absence-of-problems
 * exception class (`no regressions`, 没有回归, `fail-open` jargon) was
 * tried and removed after two review rounds of executed entrances —
 * passive voice (`no regressions have been verified`), lexicalized
 * compounds (回归测试), limiter compounds (只不过) — because an
 * exception list over natural language has no last corner, the same
 * lesson the polarity guard itself learned in #9213 (the form closes
 * what enumeration cannot). The stated residue is the honest mirror:
 * absence-of-problem phrasing that IS honest (`verified no
 * regressions`, `确认没有回归`) reads `unknown` and the chunk stays
 * under audit — the never-retire cost this module already declares as
 * its failure direction, preferable to certifying one admission. The
 * list has no last word, and the residue is stated rather than
 * papered over: a marker it misses still fails toward RETIREMENT when the
 * clause ALSO names a walk; what closes that class is the form itself —
 * the brief tells an auditor that did not walk its scope to return
 * prose, not the receipt, and prose is not the form.
 *
 * 日本語
 * 極性ガードのマーカー語彙。形式が残した節の検査の 1 つ（#9206 に対する #9213）: 否定、不能、省略のマーカーを「1 つでも」含む節は、
 * どれだけ長く対象を挙げていても「問題なし」の定型句と矛盾し、unknown と読む（`…found — I was unable to open the generated files`
 * は、告白そのものの語数だけでどの長さの下限も越える）。マーカーを伴わない逆接の語は何とも矛盾しない:
 * `…the list already covered them, but I re-verified the readers` は受領文が主張する走査そのものであり、言い逃れではない。
 * 語彙は、実行した漏れの検証で現れたマーカーの系統を挙げる: 不能（unable）、省略（failed、skipped、unchecked、untested）、
 * 浅い走査（skimmed）、中国語の単独の「不」（打不开）と「跳过」。「不过」は無害な接続詞として固定的に除外する。
 *
 * マーカー一覧は意図的に「例外なし」である（#9272）: 問題の不在を表す例外の分類（`no regressions`、没有回归、`fail-open` という専門用語）を
 * 試したが、実行で見つかった入り口のために 2 回のレビューラウンドの後で取り除いた。受動態（`no regressions have been verified`）、
 * 語彙化した複合語（回归测试）、限定の複合語（只不过）などである。自然言語に対する例外一覧には最後の隅がない。極性ガード自身が
 * #9213 で学んだのと同じ教訓である（列挙できないものは形式が塞ぐ）。明示した残余はその正直な裏返しである: 実際に正直な
 * 問題の不在の言い回し（`verified no regressions`、`确认没有回归`）は unknown と読み、チャンクは監査下に残る。これはこのモジュールが
 * 既に失敗の方向として宣言している「引退しない」コストであり、告白を 1 つ認証してしまうよりはましである。
 * 一覧に最後の語はなく、残余は取り繕わずに明示する: 一覧が見逃したマーカーは、節が「同時に」走査を挙げていれば引退の側に倒れる。
 * その分類を塞ぐのは形式そのものである: 指示書は、範囲を走査しなかった監査担当に受領文ではなく文章を返すよう伝えており、文章は形式ではない。
 */
const NEGATION_MARKER_RE =
  /\bnot\b|n['’]t\b|\bnever\b|\bno\b|\bcannot\b|\bunable\b|\bfail(?:ed|ing|s)?\b|\bskip(?:ped|ping|s)?\b|\bskim(?:med|ming|s)?\b|\bun(?:checked|tested|verified|read|opened|examined)\b|未|没|无法|跳过|不(?!过)/i;

/**
 * The brief's own all-clear vocabulary — the exact shapes
 * `DRY_RECEIPT_PHRASE` names — restates the phrase inside the receipt's
 * line (`no gaps:`, 未发现问题) instead of contradicting it. Stripped
 * before the substance floor, so a walk narrated in the brief's own words
 * is not refused by the floor and a clause made of echoed phrases cannot
 * lend it their length (the filler rides along in the strip, greedy with
 * the phrase's own). A novel positive phrasing the strip misses still
 * fails toward audit, like every other refusal here.
 *
 * 日本語
 * 指示書自身の「問題なし」の語彙（DRY_RECEIPT_PHRASE が挙げる形そのもの）は、受領文の行の中で定型句と矛盾するのではなく、
 * それを言い直しているだけである（`no gaps:`、未发现问题）。中身の下限を測る前に取り除くので、指示書の言葉で語られた走査が
 * 下限で拒否されることはなく、引用した定型句だけでできた節がその長さを借りることもできない（埋め草も、定型句と同じく貪欲に一緒に除かれる）。
 * 除去が見逃す新しい肯定表現は、ここでの他のすべての拒否と同じく監査の側に倒れる。
 */
const SATURATED_CLAUSE_RE = new RegExp(DRY_RECEIPT_PHRASE, 'gi');

/**
 * The walk the FORM's vocabulary names — the brief spells the same
 * family out when it mandates the receipt. A dry clause must carry one of
 * verbs, or name an object: a clause that names no walk proves none,
 * whatever its length and whatever markers it dodges (#9213 — the
 * unbounded hedge class no marker list closes: `overlooked`, `missed`,
 * `ignored`, `without checking`, 忽略, 略过, 遗漏 …). The test's misses
 * fail toward AUDIT — a clause whose walk verb the vocabulary does not
 * name reads `unknown` and the chunk stays hot — the opposite direction
 * of a marker miss, and the only one the module header declares.
 *
 * 日本語
 * 形式の語彙が挙げる走査。指示書は受領文を義務付ける際に同じ系統を書き出している。dry の節はこれらの動詞のいずれかを含むか、
 * 対象を挙げなければならない: 走査を挙げない節は、長さやどのマーカーを避けたかにかかわらず何も証明しない（#9213 — マーカー一覧では
 * 塞げない、上限のない言い逃れの分類: `overlooked`、`missed`、`ignored`、`without checking`、忽略、略过、遗漏 …）。
 * この検査の見逃しは監査の側に倒れる: 語彙にない走査動詞の節は unknown と読み、チャンクは熱いまま。マーカーの見逃しとは逆方向で、
 * モジュール冒頭が宣言している唯一の方向である。
 */
const WALK_VERB_SRC =
  '\\bwalk|\\bverif|\\btrace|\\bexamin|走查|核对|复核|核查|复查|重走';
const WALK_VERB_RE = new RegExp(WALK_VERB_SRC, 'i');

/**
 * The polarity guard, closed by FORM rather than enumeration (#9272,
 * rounds 4–6 — three shipped guard shapes were each falsified by
 * execution the round they landed: walk-verb lookaheads, passive-head
 * lookaheads, a `found` exemption; every one left an executed entrance
 * retiring a chunk on a receipt that admitted the walk was not done).
 * The bars:
 *
 * 1. THE LEAD (the phrase's own side of the separator) is stripped of
 *    its phrase cores and the residue is marker-tested: a hedge riding
 *    the filler (`…found but only skimmed.`) contradicts the claim
 *    exactly as one in the clause.
 * 2. THE CLAUSE must not contain the receipt's core AT ALL — a clause
 *    restating the all-clear (`no issues …`, 未发现问题 …) proves no
 *    walk, whatever follows the restatement, and no regex tells the
 *    honest `no issues were found verifying X` from the admission `no
 *    issues were found because nothing was verified`: both refuse as
 *    `receipt clause restates the all-clear`. This one bar retires the
 *    entire executed entrance family — passive voice, reduced passives,
 *    dash- or comma-spliced runs — with no lookahead and no list.
 * 3. What survives restatement is marker-tested bare: a clause carrying
 *    ANY negation, incapacity, or omission marker contradicts the
 *    phrase however long and object-named it is.
 *
 * The stated residue, declared rather than papered over: an admission
 * phrased with no restatement, no listed marker, and a walk verb
 * (`nothing was verified`, `overlooked the files`, 忽略/略过/遗漏)
 * still reads dry; what closes that class is the form itself — the
 * brief tells an auditor that did not walk its scope to return prose,
 * not the receipt, and prose is not the form — and a wrongly granted
 * retirement self-corrects at the next even-round cold check.
 *
 * 日本語
 * 列挙ではなく形式で塞いだ極性ガード（#9272、ラウンド 4〜6 — 出荷した 3 つのガードの形は、それぞれ導入されたラウンドの実行で反証された:
 * 走査動詞の先読み、受動態の主語の先読み、`found` の例外。どれも、走査をしなかったと認める受領文でチャンクを引退させる入り口を残した）。
 * 基準:
 *
 * 1. 先頭部分（区切りより定型句側）から定型句の核を取り除き、残りをマーカー検査する: 埋め草に乗った言い逃れ（`…found but only skimmed.`）は、
 *    節の中の言い逃れとまったく同様に主張と矛盾する。
 * 2. 節は受領文の核を「まったく」含んではならない: 「問題なし」を言い直す節（`no issues …`、未发现问题 …）は、その後に何が続いても
 *    走査を証明しない。正直な `no issues were found verifying X` と告白 `no issues were found because nothing was verified` を
 *    区別できる正規表現はなく、どちらも `receipt clause restates the all-clear` として拒否する。この 1 つの基準が、実行で見つかった
 *    入り口の系統全体（受動態、縮約受動、ダッシュやカンマでつないだ文）を、先読みも一覧もなしに塞ぐ。
 * 3. 言い直しを通過したものは、例外なしでマーカー検査する: 否定、不能、省略のマーカーを 1 つでも含む節は、どれだけ長く対象を挙げていても
 *    定型句と矛盾する。
 *
 * 明示した残余（取り繕わない）: 言い直しもなく、一覧のマーカーもなく、走査動詞を含む告白（`nothing was verified`、`overlooked the files`、
 * 忽略/略过/遗漏）は依然として dry と読む。その分類を塞ぐのは形式そのものである（指示書は範囲を走査しなかった監査担当に受領文ではなく
 * 文章を返すよう伝え、文章は形式ではない）。誤って与えた引退は、次の偶数ラウンドの冷えた確認で自己修正される。
 */
const DRY_RECEIPT_PHRASE_CORE = '(?:' + DRY_RECEIPT_EN + DRY_RECEIPT_ZH + ')';
const PHRASE_CORE_RE = new RegExp(DRY_RECEIPT_PHRASE_CORE, 'gi');
// 【補足】'g' フラグ付きの RegExp は .test()/.exec() のたびに lastIndex（次の検索開始位置）を更新する状態を持つため、
// 使い回すと 2 回目以降の結果が変わり得る。replace 用（PHRASE_CORE_RE, 'g'）と test 用（CLAUSE_CORE_RE, 'g' なし）を分けているのはそのため。
/** The restatement bar's own copy — non-global, so `.test` carries no lastIndex state. （言い直し基準専用のコピー。グローバルフラグなしなので、.test が lastIndex の状態を持ち越さない。） */
const CLAUSE_CORE_RE = new RegExp(DRY_RECEIPT_PHRASE_CORE, 'i');

/**
 * An ENCLOSED code span or a real path is a named object at any length —
 * a stray backtick is prose punctuation, not a quotation, and "N/A" is
 * not a path (one character on the slash's left), neither is the
 * conjunction "and/or": a path has a second slash or a dotted extension.
 *
 * 日本語
 * 「閉じた」コード片（バッククォートで囲まれた部分）や実在しそうなパスは、長さに関係なく「対象を挙げた」とみなす。
 * 単独のバッククォートは引用ではなく文章の記号であり、"N/A" はパスではない（スラッシュの左が 1 文字）、接続詞 "and/or" も同様:
 * パスには 2 つ目のスラッシュかドット付きの拡張子がある。
 */
function namesAnObject(clause: string): boolean {
  return (
    /`[^`]+`/.test(clause) ||
    /\w[\w.-]+\/[\w.$-]+\/\w/.test(clause) ||
    /\w[\w.-]+\/[\w$-]+\.\w+/.test(clause)
  );
}

// 【補足】節が走査を挙げているか: 定型句を除いた後に、走査動詞を含むか、対象（コード片・パス）を挙げていれば true。
function namesTheWalk(clause: string): boolean {
  const stripped = clause.replace(SATURATED_CLAUSE_RE, ' ');
  return WALK_VERB_RE.test(stripped) || namesAnObject(stripped);
}

/**
 * Does the clause after the receipt's separator name anything? A named
 * object clears it at any length; otherwise ~20 flattened characters, or
 * a handful of ideographs, is the least that can name a territory; "all
 * good." can not — and the floor measures the phrase-STRIPPED clause, so
 * echoed phrases cannot lend it their length (#9213). The brief's own
 * example receipt is refused outright, in ANY casing: a clause containing
 * the example's whole clause reads as the parrot it is, while real
 * parroting is partial — the shape and a phrase or two — and a partial
 * echo passes this check; what catches that is the rest of the dry bar
 * (the territory read, the substance floor). This refusal closes the
 * cheapest path: the exact sentence every auditor is handed. Misjudging
 * here fails the way everything in this module fails — the receipt reads
 * `unknown` and the chunk stays under audit.
 *
 * 日本語
 * 受領文の区切りの後の節は何かを挙げているか。対象を挙げていれば長さに関係なく合格。そうでなければ、空白を詰めて約 20 文字、
 * または数文字の漢字が、テリトリーを挙げられる最低限である。"all good." では無理である。下限は定型句を「除いた」節で測るので、
 * 引用した定型句が長さを貸すことはできない（#9213）。指示書自身の受領文の例は、大文字小文字に関係なくそのまま拒否する:
 * 例の節全体を含む節は、まさにオウム返しと読む。実際のオウム返しは部分的（形と 1〜2 の言い回し）で、部分的な引用はこの検査を通る。
 * それを捕まえるのは dry 基準の残り（テリトリーの読み取り、中身の下限）である。この拒否は最も安上がりな経路、つまりすべての
 * 監査担当に渡される文そのものを塞ぐ。ここでの誤判定は、このモジュールのすべてと同じ失敗の仕方をする: 受領文は unknown と読み、
 * チャンクは監査下に残る。
 */
function substantiveClause(clause: string): boolean {
  const c = clause.replace(/\s+/g, ' ').trim();
  if (c.length === 0) return false;
  if (
    EXAMPLE_RECEIPT_CLAUSE_LC.length > 0 &&
    c.toLowerCase().includes(EXAMPLE_RECEIPT_CLAUSE_LC)
  ) {
    return false;
  }
  const stripped = c.replace(SATURATED_CLAUSE_RE, ' ').trim();
  if (namesAnObject(stripped)) return true;
  if ((stripped.match(CJK_RE) ?? []).length >= 4) return true;
  return stripped.length >= 20;
}

/**
 * The cumulative findings list an auditor was launched against. Since #8597
 * the list rides a digest-named `.findings.md` file the prompt points at —
 * read it back; a prompt with no pointer predates the file shape (or its
 * file is gone), and the prompt itself is the fallback, which is where the
 * list lived before. The pointer is the CLI's own record's (never the
 * orchestrator's pasted copy, which `wasDeliveredVerbatim` allows additions
 * around), confined to this plan's record dir before reading; an unreadable
 * or out-of-bounds file degrades to the prompt: no entry matches there, a
 * quotation counts as a yield, and the chunk stays hot — every failure in
 * this module lands on the audit side. `memo` keys on the pointer so the
 * pairing walk reads each round's list once, not once per record.
 *
 * 日本語
 * 監査担当が起動時に渡された累積の指摘一覧。#8597 以降、一覧はプロンプトが指すダイジェスト名の `.findings.md` ファイルに載っている。
 * それを読み戻す。ポインターのないプロンプトはファイル形式より前のもの（またはファイルが消えた）で、その場合はプロンプト自体が代替となる
 * （以前は一覧がそこにあった）。ポインターは CLI 自身の記録のもの（取りまとめ役が貼り付けたコピーではない。wasDeliveredVerbatim は
 * その前後への追加を許す）で、読む前にこの計画の記録ディレクトリ内に限定する。読めない、または範囲外のファイルはプロンプトに後退する:
 * そこではどの項目も一致せず、引用は指摘ありと数えられ、チャンクは熱いまま。このモジュールのすべての失敗は監査の側に落ちる。
 * memo はポインターをキーにするので、対応付けの走査は各ラウンドの一覧を記録ごとではなく 1 回だけ読む。
 *
 * 【補足】`target.startsWith(root + sep)` によるチェックはパストラバーサル対策（記録ディレクトリ外のファイルを読ませない）。
 */

function findingsListFor(
  prompt: string,
  recordDir: string,
  memo: Map<string, string>,
): string {
  const pointer = findingsPointerOf(prompt);
  if (pointer === null) return prompt;
  const root = resolve(recordDir);
  const target = resolve(pointer);
  if (target !== root && !target.startsWith(root + sep)) return prompt;
  const cached = memo.get(pointer);
  if (cached !== undefined) return cached;
  try {
    const content = readFileSync(target, 'utf8');
    // Memoize ONLY a successful read: the pointer is shared by every chunk of
    // the round (the file key is chunk-free), so caching a failure's fallback
    // — THIS record's prompt — would serve one chunk's launch text as every
    // other chunk's findings list. On a miss each record falls back to its
    // OWN prompt (no entry matches there → stays hot), uncached.
    // 日本語
    // メモ化するのは読み取りに成功したときだけ: ポインターはラウンドの全チャンクで共有される（ファイルのキーにチャンクは含まれない）ので、
    // 失敗時の代替（この記録のプロンプト）をキャッシュすると、あるチャンクの起動文を他のすべてのチャンクの指摘一覧として返してしまう。
    // 読めなかった場合、各記録はキャッシュせずに自分自身のプロンプトへ後退する（そこではどの項目も一致しない → 熱いまま）。
    memo.set(pointer, content);
    return content;
  } catch {
    return prompt; // Fall back to this record's own prompt. （この記録自身のプロンプトに後退する。）
  }
}

/**
 * The return's `Layer walked:` lines — the brief's other mandated line
 * form, parsed by `audit-layers` — stripped beside the budget-gap lines,
 * so a dry return on a modeled-system diff (layer receipts ABOVE the
 * no-issues line) still stands ALONE. The matcher is audit-layers' own:
 * a line it would not read as a layer receipt is prose, and prose beside
 * the receipt is the form's refusal. Fence- and blockquote-aware like the
 * gap strip — a QUOTED layer line stays, and fails the form, the safe
 * way (#9213).
 *
 * 日本語
 * 戻り値の `Layer walked:` 行（指示書が定めるもう 1 つの行形式で、audit-layers が解析する）を、予算不足（budget gap）の行と並べて取り除く。
 * そうすれば、モデル化されたシステムの差分に対する dry の戻り値（「問題なし」行の「上」にレイヤーの受領文がある）でも、
 * 受領文が単独で立つ。照合器は audit-layers 自身のもの: それがレイヤーの受領文と読まない行は文章であり、受領文の横の文章は形式が拒否する。
 * 予算不足の除去と同様にコードフェンスと引用ブロックを考慮する: 引用されたレイヤー行は残り、形式に落ちる（安全側。#9213）。
 */
function stripLayerReceiptLines(finalText: string): string {
  const kept: string[] = [];
  let inFence = false;
  for (const line of finalText.split(/\r?\n/)) {
    const fence = /^[ \t]*(?:```|~~~)/.test(line);
    if (fence) inFence = !inFence;
    if (
      !fence &&
      !inFence &&
      !/^[ \t]*>/.test(line) &&
      LAYER_RECEIPT_LINE_RE.test(line)
    ) {
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n');
}

/**
 * Classify one auditor's return.
 *
 * `yielded` outranks everything: a return that files a finding against a
 * real file proves the territory hot, whatever else it says. `dry` requires
 * all of a structurally substantive no-issues receipt AND the tool calls
 * that make it believable — an agent that never opened the diff has an
 * opinion about lines it did not read, which is the whiff wearing a costume
 * (measured: 80 of 129 real transcripts made no tool call, and every one
 * still returned confident, specific-sounding prose) — AND the read must
 * land in the chunk's territory: a successful read of the diff's first
 * screenful proves nothing about lines a thousand down. Anything else is
 * `unknown`, which the scheduler treats as NOT dry — and `failure` names
 * the FIRST bar that fell, in the order the bars are checked, so the
 * scheduler can say why a twice-audited chunk never retired (#9206: the
 * refusal used to land in the same silent `unknown` for all of them).
 *
 * `territory` is the diff lines the record's own prompt bakes for this
 * chunk (1-based, inclusive); empty when it bakes no read, where the old
 * bar — any successful diff read — stands.
 *
 * 日本語
 * 監査担当 1 人の戻り値を分類する。
 *
 * yielded が何よりも優先する: 実在のファイルに対して指摘を提出した戻り値は、他に何を書いていてもテリトリーが熱いことを証明する。
 * dry には、構造的に中身のある「問題なし」受領文と、それを信じられるものにするツール呼び出しの「両方」が必要である。差分を一度も
 * 開かなかったエージェントは読んでいない行について意見を述べているだけで、それは仮装した空振りである（計測: 実際のトランスクリプト 129 件中
 * 80 件がツール呼び出しをせず、そのすべてが自信に満ちた具体的に聞こえる文章を返した）。さらに、読み取りはチャンクのテリトリーに
 * 当たっていなければならない: 差分の最初の 1 画面を読めても、1000 行下の行については何も証明しない。それ以外はすべて unknown で、
 * スケジューラーは dry ではないと扱う。failure は検査順で「最初に」落ちた基準を名指しするので、スケジューラーは 2 回監査された
 * チャンクがなぜ引退しなかったかを言える（#9206: 以前はどの拒否も同じ無言の unknown に落ちていた）。
 *
 * territory は、記録自身のプロンプトがこのチャンクに埋め込んだ差分の行範囲（1 始まり、両端を含む）。読み取りが埋め込まれていなければ空で、
 * その場合は旧来の基準（差分の読み取りが 1 回でも成功したか）が適用される。
 *
 * 【補足】検査の順序（最初に落ちたものが failure になる）:
 * 1. 戻ってきたか → 2. 累積の指摘一覧にまだ無い指摘があれば yielded → 3. ツール呼び出しの成功 → 4. 差分の読み取り → 5. テリトリーの読み取り →
 * 6. 受領文の一致 → 7. 受領文の単独性 → 8. 先頭部の否定マーカー → 9. 節の言い直し → 10. 節の否定マーカー → 11. 走査の明示 →
 * 12. 節の中身の下限 → 13. 指摘一覧の読み取り → すべて通れば dry。
 */
function classifyReturn(
  rec: AgentRecord,
  territory: Array<[number, number]>,
  findingsList: string,
  findingsRead: boolean,
): Classification {
  // RETURNED, before anything else — the yield branch included: `finalText`
  // keeps the last non-empty assistant text, narration included, so a
  // died-mid-flight auditor's flushed narration can carry a receipt shape
  // or a quoted finding; neither is a return.
  // 日本語
  // 何よりも先に「戻ってきたか」（yield の分岐も含む）: finalText は最後の空でないアシスタントの文（途中経過の語りも含む）を保持するので、
  // 実行途中で終了した監査担当が書き出した語りに、受領文の形や引用した指摘が含まれ得る。どちらも戻り値ではない。
  if (!rec.returned) {
    return { outcome: 'unknown', failure: 'auditor never returned' };
  }
  const text = rec.finalText.trim();
  if (SEVERITY_LINE_RE.test(text)) {
    // The cumulative list is on hand for this agent: since #8597 it rides
    // a digest-named findings file the launch prompt points at (before, it
    // was folded into the prompt verbatim), and every entry in it is a full
    // block — File AND Severity. An auditor explaining "already covered,
    // not re-reporting" can quote one whole, and the quotation must not
    // read as a filing: an entry whose exact file line is already on the
    // list cannot be a new finding against it. Skipping costs an audit at
    // most; counting a quotation re-opens the never-retire direction on
    // the loop's most common honest return.
    // 日本語
    // このエージェントには累積の一覧が手元にある: #8597 以降、一覧は起動プロンプトが指すダイジェスト名の指摘ファイルに載り
    // （以前はプロンプトに逐語で埋め込まれていた）、その各項目は File と Severity を持つ完全なブロックである。
    // 「既に報告済みなので再報告しない」と説明する監査担当は項目全体を引用し得るが、その引用を提出と読んではならない:
    // ファイル行がそのまま既に一覧にある項目は、一覧に対する新しい指摘ではあり得ない。飛ばしても失うのは最大で監査 1 回分だが、
    // 引用を数えると、ループで最も多い正直な戻り値について「引退しない」方向を再び開いてしまう。
    for (const m of text.matchAll(FILE_LINE_RE)) {
      const file = (m[1] ?? '').trim();
      if (file === '' || /^N\/A\b/i.test(file)) continue;
      if (findingsList.includes(`**File:** ${file}`)) continue;
      return { outcome: 'yielded', failure: null, filedFile: file };
    }
  }
  // The receipt is judged WITHOUT its budget-gap disclosure lines. Two
  // failure modes bound this from opposite sides. An auditor's admission of
  // what its soft ceiling cut short must not double as the receipt's
  // substantive clause — stripped, a return whose only substance was its
  // disclosures reads `unknown` and the chunk stays under audit. But a
  // receipt that is substantive WITHOUT them — a real walk of the
  // territory, proven by the same tool-call and territory-read bar as
  // ever, that found nothing new and separately disclosed exploration it
  // did not take — still retires: an earlier draft read any gap-bearing
  // return as `unknown`, and since a reverse auditor's ceiling is routinely
  // met (its brief orders a 65-82 KB findings list read in full), that made
  // convergence impossible and ran every budgeted loop to the round cap —
  // the exact never-retire failure this module's own docstrings warn
  // about. The gap itself is not lost: coverage reports it and Step 3D
  // rules on it; retirement certifies the audit that DID happen, not the
  // exploration that did not.
  // Re-trimmed after the strip: a disclosure line parted from the receipt
  // by a blank line leaves a leading \n, and the anchored matcher's ^ must
  // not die on the strip's own leftover whitespace (#9213).
  // 日本語
  // 受領文は予算不足の開示行を「除いて」判定する。2 つの失敗の仕方が、これを反対側から挟む。
  // 監査担当が「上限のために途中で打ち切ったもの」を認める記述が、受領文の中身のある節を兼ねてはならない: 除去すると、
  // 開示だけが中身だった戻り値は unknown と読み、チャンクは監査下に残る。一方、それが「なくても」中身のある受領文
  // （これまでと同じツール呼び出しとテリトリー読み取りの基準で証明された実際の走査で、新しい問題は見つからず、行わなかった探索を別途開示したもの）
  // は引退できる: 以前の案は予算不足を含む戻り値をすべて unknown と読んでいたが、逆監査担当の上限はふつうに到達する
  // （指示書が 65〜82 KB の指摘一覧の全読を命じるため）ので、収束が不可能になり、予算付きのループはすべてラウンド上限まで回った。
  // このモジュール自身の doc コメントが警告する「引退しない」失敗そのものである。予算不足自体は失われない: 確認範囲の集計が報告し、
  // ステップ 3D がそれを判定する。引退が認証するのは実際に行われた監査であり、行われなかった探索ではない。
  // 除去の後にもう一度 trim する: 受領文と空行で隔てられた開示行は先頭に \n を残し、先頭固定の照合器の ^ が除去の残した空白で失敗してはならない（#9213）。
  const judged = stripLayerReceiptLines(stripBudgetGapLines(text)).trim();
  const receipt = DRY_RECEIPT_RE.exec(judged);
  // The clause is cut at any INLINE disclosure marker before its checks
  // run: a one-line return (`No new issues found — …; Budget gap: X`)
  // slips past the line-based strip, and the clause capture would
  // otherwise absorb the gap text and get its substantiveness from it —
  // the admission doubling as the receipt again, one line lower. The
  // `Layer walked:` label fused onto the receipt's line is the same
  // absorption one marker over: the label's own "walked" passes the walk
  // test and its length the substance floor, certifying a receipt the
  // identical two-line form refuses (#9213) — cut at whichever marker
  // comes first.
  // 日本語
  // 節の検査の前に、行内の開示マーカーで節を切る: 1 行の戻り値（`No new issues found — …; Budget gap: X`）は行単位の除去をすり抜け、
  // 節のキャプチャが予算不足の文を取り込んで、その中身で合格してしまう（告白が受領文を兼ねる問題の 1 行下での再発）。
  // 受領文の行に続けて書かれた `Layer walked:` ラベルも、マーカーが違うだけで同じ取り込みである: ラベル自身の "walked" が走査検査を通り、
  // その長さが中身の下限を通って、同一の 2 行形式なら拒否される受領文を認証してしまう（#9213）。先に現れたマーカーで切る。
  const clause = receipt?.[1] ?? '';
  const inlineGap = INLINE_BUDGET_GAP_RE.exec(clause);
  const inlineLayer = INLINE_LAYER_WALKED_RE.exec(clause);
  const cutAt = Math.min(
    inlineGap?.index ?? clause.length,
    inlineLayer?.index ?? clause.length,
  );
  const judgedClause = clause.slice(0, cutAt);
  // 【補足】unknown は「unknown 判定の Classification を作る」小さなヘルパー（アロー関数）。以下の if 群は上から順に基準を検査し、最初に落ちたところで返す。
  const unknown = (failure: CertificationFailure): Classification => ({
    outcome: 'unknown',
    failure,
  });
  if (rec.successfulToolCalls === 0) return unknown('no successful tool calls');
  if (rec.diffToolCalls === 0) return unknown('no read of the diff');
  if (!openedTheTerritory(rec.diffReads, territory))
    return unknown('territory read missing');
  if (receipt === null) return unknown('receipt not matched');
  // The receipt must STAND ALONE: the form is the whole return once the
  // structured lines are stripped, so prose after the receipt's line is
  // not the form — an admission there reads exactly as one inside the
  // clause, and the anchor refuses prose BEFORE it the same way (#9213):
  // identical prose on either side of the line, identical `unknown`.
  // 日本語
  // 受領文は「単独で立つ」こと: 構造化された行を除いた後は形式が戻り値全体なので、受領文の行の後の文章は形式ではない。
  // そこにある告白は節の中にある場合とまったく同じに読まれ、先頭固定は「前」の文章を同じように拒否する（#9213）:
  // 行のどちら側でも同じ文章なら、同じ unknown。
  if (judged.slice(receipt[0].length).trim() !== '')
    return unknown('receipt not alone');
  // The polarity bars, each naming itself (#9259) and each single-domain
  // (#9272 — no bar reads across the lead/clause boundary, so the split
  // cannot hide a cross-boundary run from a guard that needs it):
  //
  // The LEAD: its own phrase core is expected there — strip it and
  // marker-test the residue, so a hedge riding the filler
  // (`…found but only skimmed.`) contradicts the claim exactly as one
  // inside the clause.
  //
  // 日本語
  // 極性の基準。それぞれ自分の名前を持ち（#9259）、それぞれ単一の領域だけを見る（#9272 — 先頭部と節の境界をまたいで読む基準はないので、
  // 分割によって境界をまたぐ文を、それを必要とするガードから隠すことはできない）:
  //
  // 先頭部: そこに自分の定型句の核があるのは想定どおり。それを除いて残りをマーカー検査するので、埋め草に乗った言い逃れ
  // （`…found but only skimmed.`）は節の中の言い逃れとまったく同様に主張と矛盾する。
  const receiptLead = receipt[0].slice(0, receipt[0].length - clause.length);
  if (NEGATION_MARKER_RE.test(receiptLead.replace(PHRASE_CORE_RE, ' ')))
    return unknown('receipt lead contradicts the phrase');
  // The CLAUSE must not restate the all-clear at all — the form's close
  // over the executed passive/reduced-passive/spliced entrance family,
  // no enumeration (#9272).
  // 日本語
  // 節は「問題なし」を一切言い直してはならない: 実行で見つかった受動態・縮約受動・連結文の入り口の系統を、列挙なしに形式で塞ぐ（#9272）。
  if (CLAUSE_CORE_RE.test(judgedClause))
    return unknown('receipt clause restates the all-clear');
  if (NEGATION_MARKER_RE.test(judgedClause))
    return unknown('receipt clause contradicts the phrase');
  if (!namesTheWalk(judgedClause))
    return unknown('receipt clause names no walk');
  if (!substantiveClause(judgedClause))
    return unknown('receipt clause too thin');
  // The DRY bar only, and last: the brief's whole method is the comparison
  // against the cumulative findings list, and a no-issues receipt from an
  // auditor that never opened the list certifies a comparison nobody made.
  // A filed YIELD (above) needs no such gate — the finding proves the
  // territory hot whatever else was skipped, and gating it before
  // classification flipped a round from yielded to dry and retired a chunk
  // with a live finding.
  // 日本語
  // dry の基準だけに適用し、最後に置く: 指示書の方法全体が累積の指摘一覧との比較であり、一覧を一度も開かなかった監査担当の「問題なし」受領文は、
  // 誰も行っていない比較を認証することになる。提出された指摘（上）にはこのゲートは要らない: 指摘は他に何を飛ばしていてもテリトリーが熱いことを
  // 証明し、分類の前にゲートをかけると、あるラウンドが yielded から dry に反転し、有効な指摘のあるチャンクを引退させてしまった。
  if (!findingsRead) return unknown('findings list unread');
  return { outcome: 'dry', failure: null };
}

/**
 * Whether any of the transcript's reads lands in the chunk's baked
 * territory. Overlap is the bar, not containment: an honest auditor pages
 * an oversized chunk, and each page overlaps the territory even though no
 * single read holds it all. A read with no line range (a `read_file` with
 * no limit) proves no lines at all and overlaps nothing.
 *
 * 日本語
 * トランスクリプトの読み取りのいずれかが、チャンクに埋め込まれたテリトリーに当たっているか。基準は包含ではなく重なり:
 * 正直な監査担当は大きすぎるチャンクをページ分けして読み、どの 1 回の読み取りも全体を含まなくても、各ページはテリトリーと重なる。
 * 行範囲のない読み取り（limit なしの read_file）は何の行も証明せず、何とも重ならない。
 *
 * 【補足】区間 [s, e] と [ts, te] が重なる条件は `s <= te && ts <= e`（閉区間の重なり判定の定石）。
 */
export function openedTheTerritory(
  diffReads: Array<[number, number]>,
  territory: Array<[number, number]>,
): boolean {
  if (territory.length === 0) return true;
  return diffReads.some(([s, e]) =>
    territory.some(([ts, te]) => s <= te && ts <= e),
  );
}

/**
 * One outcome for one (chunk, round), from every record and transcript that
 * spoke to it. A round can legitimately have several of both — a same-round
 * rebuild with corrected rules is a second record; a relaunch is a second
 * transcript — and the merge fails toward auditing: any yield proves the
 * territory hot, a dry needs at least one substantive receipt and no yield,
 * and an empty set proves nothing.
 *
 * 日本語
 * 1 つの（チャンク、ラウンド）について、それに関わるすべての記録とトランスクリプトから 1 つの結果を出す。1 ラウンドに両方が複数あるのは
 * 正当である（規則を直して同じラウンドを作り直せば 2 つ目の記録、再起動すれば 2 つ目のトランスクリプト）。統合は監査の側に倒れる:
 * yielded が 1 つでもあればテリトリーは熱く、dry には中身のある受領文が少なくとも 1 つあり yielded がないことが必要で、空集合は何も証明しない。
 */
function mergeOutcomes(outcomes: AuditOutcome[]): AuditOutcome {
  if (outcomes.includes('yielded')) return 'yielded';
  if (outcomes.includes('dry')) return 'dry';
  return 'unknown';
}

/**
 * The launch a reverse-audit round was built in. Rounds 1 and 2 are the
 * convergence pair — both built, on one findings list and in one workflow,
 * before either returns (SKILL.md Step 5), whatever order a concurrency
 * limit then runs them in — so they are ONE launch, the way SKILL.md counts
 * the pair for convergence. Every later round is its own launch, built after
 * the merge of everything before it.
 *
 * 日本語
 * 逆監査ラウンドが作成された起動（launch）。ラウンド 1 と 2 は収束ペアである: 同時実行数の制限によって実際の実行順がどうなろうと、
 * どちらかが戻る前に、1 つの指摘一覧に対し 1 つのワークフローで両方とも作成される（SKILL.md ステップ 5）。そのため、SKILL.md が収束のために
 * ペアを数えるのと同じく、両者は「1 つの」起動である。それ以降のラウンドは、それまでのすべてのマージ後に作られる、それぞれ独立の起動である。
 *
 * 【補足】例: launchOf(1) = launchOf(2) = 2、launchOf(3) = 3。
 */
function launchOf(round: number): number {
  return Math.max(round, CONVERGENCE_PAIR_LAST_ROUND);
}

// 【補足】const は宣言より前で参照すると実行時エラー（TDZ）になるが、launchOf は呼び出し時（モジュール読み込み後）に参照するので問題ない。
/** The later round of the convergence pair. （収束ペアの後のほうのラウンド。） */
const CONVERGENCE_PAIR_LAST_ROUND = 2;

/**
 * Which chunks round `round` owes an auditor, from the audit history the
 * harness and the prompt records agree on — plus every block a launch names
 * but did not itself pair with, which can only keep a chunk under audit.
 *
 * Retirement: a chunk whose two most recent audits are both `dry` is due
 * only on even rounds — one round skipped, one round cold-checked,
 * alternating on a SINGLE global parity every retired chunk shares, so
 * staggered certificates re-align and the all-retired convergence stays
 * reachable (the loop below says why the anchor is not the chunk's own
 * parity). A retired chunk whose cold check yields simply stops satisfying
 * the two-most-recent-dry rule and is due every round again; no state is
 * kept anywhere, the history IS the state.
 *
 * Narrowing (#10104): on a fix-audit round the caller passes the delta
 * territories, and from round 3 a NON-delta chunk leaves the wave after ONE
 * substantive dry LAUNCH — every member of it dry — and no alternating cold
 * check brings it back. That is the posture's deliberate recall trade
 * ("re-launch only the chunks that produced findings in the previous wave,
 * plus the delta chunks"), read the way SKILL.md reads "previous": the
 * convergence pair is one wave. It narrows the wave's WIDTH instead of
 * lowering the round cap, because the late waves are where measured
 * fix-induced Criticals kept surfacing. The failure directions are
 * unchanged: an `unknown` outcome still reads as hot, a yield still
 * re-launches, and with no narrowing context the schedule is exactly what
 * it always was.
 *
 * Throws whatever the transcript or record readers throw
 * (`TranscriptsUnavailableError` included): the CALLER owns the fail-open,
 * because the right degradation — build every chunk — is a build decision,
 * not a schedule.
 *
 * 日本語
 * ハーネスとプロンプト記録が一致する監査履歴から、ラウンド round で監査担当が必要なチャンクを求める。加えて、起動が指名したが
 * 自分では対応付かなかったすべてのブロック（これはチャンクを監査下に留める方向にしか働かない）。
 *
 * 引退: 直近 2 回の監査がどちらも dry のチャンクは偶数ラウンドだけ対象になる。1 ラウンド飛ばし、1 ラウンド冷えた確認を行う。
 * これはすべての引退済みチャンクが共有する「単一の全体の偶奇」で交互になるので、ずれて取得した認証も揃い直し、全チャンク引退による
 * 収束に到達できる（起点がチャンク自身の偶奇ではない理由は下のループで説明する）。冷えた確認で指摘が出た引退済みチャンクは、
 * 単に「直近 2 回が dry」の規則を満たさなくなり、再び毎ラウンド対象になる。状態はどこにも保持しない。履歴そのものが状態である。
 *
 * 絞り込み（#10104）: 修正監査ラウンドでは呼び出し側が delta のテリトリーを渡し、ラウンド 3 からは delta 以外のチャンクが、
 * 中身のある dry の起動（そのメンバー全員が dry）を「1 回」経ればウェーブを離れ、1 ラウンドおきの冷えた確認でも戻らない。
 * これはこの姿勢が意図した再現率のトレードオフ（「前回のウェーブで指摘を出したチャンクと delta のチャンクだけを再起動する」）であり、
 * 「前回」は SKILL.md の読み方に従う（収束ペアで 1 ウェーブ）。ラウンド上限を下げるのではなくウェーブの「幅」を絞るのは、
 * 修正が引き起こす Critical が実測で後半のウェーブに現れ続けたからである。失敗の方向は変わらない: unknown は熱いと読み、
 * yielded は再起動し、絞り込みの文脈がなければスケジュールは従来とまったく同じ。
 *
 * トランスクリプトや記録の読み取り側が投げる例外（TranscriptsUnavailableError を含む）はそのまま投げる: fail-open は呼び出し側の責任である。
 * 正しい劣化（全チャンクを作成する）はスケジュールではなく作成の判断だからである。
 *
 * 【補足】引数: planPath ＝計画 JSON のパス、chunkIds ＝全チャンク ID、round ＝今回のラウンド番号（1 始まり）、
 * env ＝環境変数（テストで差し替え可能にするため既定値 process.env の引数にしている）、diffPath ＝差分ファイルのパス（テリトリー判定用）、
 * narrowing ＝修正監査ラウンドでの delta チャンク集合（null/省略なら絞り込みなし）。
 */
export function scheduleReverseAuditRound(
  planPath: string,
  chunkIds: number[],
  round: number,
  env: NodeJS.ProcessEnv = process.env,
  diffPath?: string,
  narrowing?: { deltaChunkIds: ReadonlySet<number> } | null,
): RoundSchedule {
  // Rounds 1 and 2 establish each chunk's record; retirement needs two
  // consecutive dry audits, so nothing can retire before round 3.
  // ラウンド 1 と 2 は各チャンクの実績を作る。引退には連続 2 回の dry 監査が必要なので、ラウンド 3 より前には何も引退できない。
  if (round < 3) {
    return {
      due: [...chunkIds],
      coldChecks: [],
      skipped: [],
      narrowed: [],
      converged: false,
      diagnostics: [],
    };
  }

  // Transcripts older than the plan belong to a previous review in the same
  // session — the same collision `coverageFromTranscripts` guards against.
  // The records take the SAME fence: nothing clears the record dir, and the
  // CI retry of a dead attempt re-runs the review at the same plan path with
  // the dead attempt's records still on disk. The retry's honest launch —
  // its findings list a superset of the dead attempt's, in the same order —
  // verbatim-contains BOTH records for a (chunk, round), so unfenced records
  // trip the injectivity guard below (two records, one transcript, neither
  // certified): fail-safe, but retirement silently off on exactly the
  // retries with the least time left. A record older than the plan is the
  // dead attempt's, and reads as absent.
  // 日本語
  // 計画より古いトランスクリプトは、同じセッション内の以前のレビューのもの（coverageFromTranscripts が防いでいるのと同じ衝突）。
  // 記録も同じ境界（フェンス）で区切る: 記録ディレクトリを消すものは何もなく、失敗した試行の CI 再試行は、失敗した試行の記録がディスクに
  // 残ったまま同じ計画パスでレビューを再実行する。再試行の正直な起動（指摘一覧は失敗した試行のものを同じ順序で含む上位集合）は、
  // ある（チャンク、ラウンド）について「両方の」記録を逐語で含むので、区切らない記録は下の単射性ガード（記録 2 つ、トランスクリプト 1 つ、
  // どちらも認証されない）に引っかかる。安全側ではあるが、残り時間が最も少ない再試行でこそ引退が黙って無効になる。
  // 計画より古い記録は失敗した試行のもので、存在しないものとして読む。
  // 【補足】since ＝計画ファイルの更新時刻（ミリ秒）。これより古いトランスクリプト・記録は今回の試行のものではないとみなす。
  const since = statSync(planPath).mtimeMs;
  // Run-scoped: a resumed run's earlier rounds ran in a different session,
  // and their dry receipts are exactly what lets the continuation retire
  // territory instead of re-auditing it. The fence stays the plan's mtime,
  // which a resume deliberately leaves untouched.
  // `currentDirOptional`: a resumed run schedules its next round BEFORE
  // launching any current-session agent, so its own transcript dir does not
  // exist yet; without the option this throws and re-audits territory the
  // prior attempt already retired.
  // 日本語
  // 実行（run）単位: 再開した実行の以前のラウンドは別のセッションで動いており、それらの dry 受領文こそ、続きの実行が監査し直さずに
  // テリトリーを引退させるための材料である。境界は計画の更新時刻のまま（再開は意図的にそれを変えない）。
  // currentDirOptional: 再開した実行は現在のセッションのエージェントを起動する「前に」次のラウンドをスケジュールするので、
  // 自分のトランスクリプトディレクトリはまだ存在しない。このオプションがないと例外になり、前の試行が既に引退させたテリトリーを再監査してしまう。
  const transcripts = readRunTranscripts(planPath, since, env, diffPath, {
    currentDirOptional: true,
  });
  const built = readRecordedPrompts(planPath, since);

  // The prior-round records: one per (chunk, round) prompt this CLI built.
  // Only PRIOR rounds are history — a record of the round being built is a
  // rebuild of it (a repaired delivery), not evidence about the territory.
  // 日本語
  // 過去ラウンドの記録: この CLI が作った（チャンク、ラウンド）のプロンプトごとに 1 つ。履歴になるのは「過去の」ラウンドだけ:
  // 作成中のラウンドの記録はその作り直し（配送の修復）であり、テリトリーについての証拠ではない。
  const recordDir = promptRecordDir(planPath);
  const findingsMemo = new Map<string, string>();
  const records: Array<{
    chunkId: number;
    round: number;
    digest: string;
    lines: string[];
    territory: Array<[number, number]>;
    findings: string;
    pointer: string | null;
    key: string;
    /** When its block was built — birth time, else last write — for the clock. （そのブロックが作成された時刻。生成時刻、なければ最終書き込み時刻。時系列の判定用。） */
    builtAt: number;
  }> = [];
  for (const [key, prompt] of built) {
    const m = RECORD_KEY_RE.exec(key);
    if (!m) continue;
    const r = Number(m[2]);
    if (r >= round) continue;
    // The block's first build in this attempt, as far as the record shows.
    // `recordPrompt` rewrites a record in place, so a reprint under the same
    // key — Step 5's single-auditor repair — moves its mtime but not its birth
    // time; the earlier of the two is read, so a birth time later than the
    // last write (mtime set back) never dates a record past it. A record born
    // before the plan is a dead attempt's that this attempt wrote again, and a
    // filesystem that keeps no birth time reports 0: both date from the last
    // write. A record whose first write was lost is born at the repair that
    // wrote it. A record whose time cannot be read (a race with a cleanup)
    // reads as built before every return, so any earlier return that was not
    // dry holds its launch.
    // 日本語
    // 記録から分かる範囲での、この試行におけるブロックの最初の作成時刻。recordPrompt は記録をその場で書き換えるので、同じキーでの
    // 再出力（ステップ 5 の単独監査担当の修復）は mtime を動かすが生成時刻（birth time）は動かさない。両者の早いほうを読むので、
    // 最終書き込みより後の生成時刻（mtime を巻き戻した場合）が記録をそれより後の日付にすることはない。計画より前に生まれた記録は、
    // この試行が書き直した失敗した試行のものであり、生成時刻を保持しないファイルシステムは 0 を返す: どちらも最終書き込みを日付とする。
    // 最初の書き込みが失われた記録は、それを書いた修復の時点で生まれたことになる。時刻を読めない記録（後片付けとの競合）は、
    // すべての戻り値より前に作成されたと読むので、それより前の dry でない戻り値はその起動を引き留める。
    let builtAt = -Infinity;
    try {
      const st = statSync(recordedPromptPath(planPath, key));
      builtAt =
        st.birthtimeMs >= since
          ? Math.min(st.birthtimeMs, st.mtimeMs)
          : st.mtimeMs;
    } catch {
      // Left at -Infinity. （-Infinity のまま残す。）
    }
    records.push({
      chunkId: Number(m[1]),
      round: r,
      digest: m[3],
      // Flattened ONCE per record, beside the once-per-transcript flatten
      // below: the pairing walk pays neither half per (record, transcript)
      // pair.
      // 日本語
      // 記録ごとに 1 回だけ平坦化する（下のトランスクリプトごとに 1 回の平坦化と対になる）: 対応付けの走査は、
      // （記録、トランスクリプト）の組ごとにどちらの半分の費用も払わない。
      lines: promptLines(prompt),
      territory: bakedRanges(prompt, diffPath),
      findings: findingsListFor(prompt, recordDir, findingsMemo),
      pointer: findingsPointerOf(prompt),
      key,
      builtAt,
    });
  }

  // Which transcripts certify which record — injectively, in the direction
  // that actually bounds the shortcut: how many RECORDS each transcript
  // matches. `wasDeliveredVerbatim` allows additions, so a launch prompt
  // that verbatim-contains SEVERAL recorded prompts matches every one of
  // them: one agent handed several blocks (or a whole round concatenated)
  // is the shortcut this module exists to catch. That shortcut is ONE
  // launch, and counting transcripts per record cannot see it — the single
  // transcript is each record's unique match, so every chunk would be
  // credited the same dry receipt and the round would retire whole. So
  // invert the relation: a transcript that matches several records names
  // no territory specifically and certifies none — the failure lands where
  // every failure here lands, on the audit side. Honest launches are
  // untouched either way: the round number and each chunk's territory are
  // baked into the prompt, so one matches exactly one record, its own —
  // and several honest transcripts for one record (the mandated whiff
  // relaunch) each certify it, the multi-transcript merge `mergeOutcomes`
  // promises.
  //
  // 日本語
  // どのトランスクリプトがどの記録を認証するか。近道を実際に抑える方向、つまり「各トランスクリプトが何件の記録に一致するか」で単射的に決める。
  // wasDeliveredVerbatim は追加を許すので、複数の記録済みプロンプトを逐語で含む起動プロンプトはそのすべてに一致する:
  // 1 人のエージェントに複数のブロックを渡す（またはラウンド全体を連結して渡す）ことこそ、このモジュールが捕まえるべき近道である。
  // その近道は「1 回の」起動であり、記録ごとにトランスクリプトを数えても見えない: 単一のトランスクリプトが各記録の唯一の一致になるので、
  // すべてのチャンクが同じ dry 受領文で認められ、ラウンド全体が引退してしまう。そこで関係を逆にする: 複数の記録に一致するトランスクリプトは
  // 特定のテリトリーを指しておらず、何も認証しない。失敗はここでのすべての失敗と同じく監査の側に落ちる。正直な起動はどちらにしても影響を受けない:
  // ラウンド番号と各チャンクのテリトリーはプロンプトに埋め込まれているので、正直な起動はちょうど 1 つの記録（自分のもの）に一致する。
  // 1 つの記録に対する複数の正直なトランスクリプト（義務付けられた空振り時の再起動）はそれぞれそれを認証する。mergeOutcomes が約束する
  // 複数トランスクリプトの統合である。
  //
  // The pairing walk is O(records × transcripts) over multi-KB prompts, on
  // the critical path before the round is admitted — so cut the transcript
  // side down to the launches that carry the role marker first — a launch
  // that could match any record contains it, and so does a call that opened
  // a block's brief (see REVERSE_AUDIT_MARKER) — and
  // flatten each survivor ONCE instead of once per pair (the record side is
  // already flattened once per record, above). A transcript the cut drops
  // certifies nothing; if its record was lost as well, nothing here names its
  // block either — a double fault DESIGN.md lists.
  //
  // 日本語
  // 対応付けの走査は数 KB のプロンプトに対する O(記録数 × トランスクリプト数) で、ラウンドが受理される前のクリティカルパス上にある。
  // そこでまずトランスクリプト側を役割マーカーを含む起動に絞り込み（どの記録にも一致し得る起動はそれを含み、ブロックの指示書を開いた呼び出しも
  // 同様。REVERSE_AUDIT_MARKER 参照）、残ったものを組ごとではなく 1 回だけ平坦化する（記録側は上で記録ごとに 1 回平坦化済み）。
  // 絞り込みで落としたトランスクリプトは何も認証しない。その記録も失われていれば、ここでそのブロックを指名するものも何もない。
  // DESIGN.md が挙げる二重障害である。
  const candidates = transcripts
    .filter(
      (t) =>
        t.launchPrompt.includes(REVERSE_AUDIT_MARKER) ||
        t.successfulCallArgs.some((a) => a.includes(REVERSE_AUDIT_MARKER)),
    )
    .map((t) => ({ transcript: t, flat: flattenPrompt(t.launchPrompt) }));
  // 【補足】matchesByRecord[i] ＝ records[i] のプロンプトを逐語で含む（配送された）トランスクリプトの一覧。
  const matchesByRecord = records.map((rec) =>
    candidates
      .filter((c) => deliveredVerbatimLines(c.flat, rec.lines))
      .map((c) => c.transcript),
  );
  // Which record keys each launch paired with, and which keys it names.
  // Every launch block points its agent at the brief filed under the
  // record's own key, in this plan's record dir (`writeBrief`), so a
  // transcript names every key it was launched for whether or not the record
  // beside the brief survived. The keys are read from the flattened launch,
  // the text the pairing itself reads: a delivery the delivery check accepts —
  // a path re-wrapped at one of its spaces — names the same keys. The match
  // reads only the tail every absolute spelling of this plan's record dir
  // shares — the dir's own name, then the key, in any letter case — so a plan
  // spelled through a symlinked directory, a relative path or another case
  // (the same directory on a case-insensitive filesystem) names the same
  // keys, and a path that merely ends that way names a key too, which costs
  // an audit.
  // 日本語
  // 各起動がどの記録キーと対応付き、どのキーを指名しているか。すべての起動ブロックは、この計画の記録ディレクトリ内に記録自身のキーで
  // 保存された指示書をエージェントに指す（writeBrief）ので、トランスクリプトは、指示書の横の記録が残っているかどうかにかかわらず、
  // 起動対象のすべてのキーを指名する。キーは平坦化した起動、つまり対応付けそのものが読むテキストから読む: 配送確認が受け入れる配送
  // （空白の位置でパスを折り返したもの）は同じキーを指名する。照合は、この計画の記録ディレクトリのどの絶対表記にも共通する末尾
  // （ディレクトリ自身の名前、続いてキー、大文字小文字は不問）だけを読む。そのため、シンボリックリンク経由、相対パス、別の大文字小文字
  // （大文字小文字を区別しないファイルシステム上の同じディレクトリ）で綴った計画も同じキーを指名する。単にその形で終わるだけのパスもキーを
  // 指名するが、その代償は監査 1 回分である。
  const paired = new Map<AgentRecord, Set<string>>();
  matchesByRecord.forEach((matches, i) => {
    for (const t of matches) {
      const keys = paired.get(t) ?? new Set<string>();
      keys.add(records[i].key);
      paired.set(t, keys);
    }
  });
  const recordTail = sep + basename(recordDir) + sep;
  // 【補足】briefKeyRe は `<記録ディレクトリ名>/reverse-audit--chunk-N--round-K--<digest>.brief.md` を探す正規表現を作る。
  // tail 内の正規表現の特殊文字は replace でエスケープする。lead/quote は「起動文中の素のパス」と「JSON 文字列値の中のパス」を切り替えるためのもの。
  const briefKeyRe = (lead: string, tail: string, quote: string) =>
    new RegExp(
      `${quote}${lead}${tail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` +
        `reverse-audit--chunk-(\\d+)--round-(\\d+)--([0-9a-f]+)\\.brief\\.md${quote}`,
      'gi',
    );
  const launchedKey = briefKeyRe('', flattenPrompt(recordTail), '');
  // Two more ways a launch names a block. Its delivery may carry every line of
  // the block's record but the brief line, dropped or re-spelled on the way —
  // read against every record except those of a (chunk, round) the launch
  // paired with, since a rebuild on an empty list can differ from its
  // sibling's record in the brief line alone. And a launch that paired with no
  // record names the brief its agent opened: a call the harness recorded,
  // read as a whole JSON string value ending in that tail, the evidence
  // `openedBrief` reads. A paired launch's own record already names its
  // block, and opening a sibling's brief is not running it: for a paired
  // launch an opened brief counts only when no launch paired with its block's
  // record — lost or too partly written to pair, a dead attempt's, or of a
  // round not yet history — and then it names that block like any other, so
  // the launch certifies nothing.
  // 日本語
  // 起動がブロックを指名する方法はさらに 2 つある。配送が、途中で指示書の行だけを落としたり綴り直したりして、ブロックの記録の他の行を
  // すべて含む場合: 起動が対応付いた（チャンク、ラウンド）の記録を除くすべての記録に対して読む。空の一覧での作り直しは、兄弟の記録と
  // 指示書の行だけが異なり得るからである。そして、どの記録とも対応付かなかった起動は、そのエージェントが開いた指示書を指名する:
  // ハーネスが記録した呼び出しを、その末尾で終わる JSON 文字列値全体として読む（openedBrief が読む証拠）。対応付いた起動自身の記録は
  // 既にそのブロックを指名しており、兄弟の指示書を開くことはそれを実行することではない: 対応付いた起動については、開いた指示書は
  // そのブロックの記録とどの起動も対応付かなかった場合（失われた、対応付けられないほど部分的にしか書かれなかった、失敗した試行のもの、
  // まだ履歴になっていないラウンドのもの）に限って数え、その場合は他と同様にそのブロックを指名するので、その起動は何も認証しない。
  const openedKey = briefKeyRe(
    '[^"]*',
    JSON.stringify(recordTail).slice(1, -1),
    '"',
  );
  const briefless = records.map((rec) => {
    const brief = flattenPrompt(
      `${recordTail}${encodeURIComponent(rec.key)}.brief.md`,
    ).toLowerCase();
    return rec.lines.filter((l) => !l.toLowerCase().includes(brief));
  });
  const keyOf = (m: RegExpMatchArray) => ({
    chunk: Number(m[1]),
    round: Number(m[2]),
    digest: m[3],
    key: `reverse-audit--chunk-${m[1]}--round-${m[2]}--${m[3]}`,
  });
  const pairedKeys = new Set(
    records
      .filter((_, i) => matchesByRecord[i].length > 0)
      .map((rec) => rec.key),
  );
  const named = new Map<
    AgentRecord,
    Array<{ chunk: number; round: number; digest: string; key: string }>
  >();
  // 【補足】named ＝トランスクリプト（起動）ごとに、それが指名しているブロックのキー一覧。上で説明した 3 つの経路
  // （起動文中の指示書パス、指示書行を除いた逐語一致、開いた指示書）から集める。
  for (const { transcript: t, flat } of candidates) {
    const keys = [...flat.matchAll(launchedKey)].map(keyOf);
    const own = records.filter((rec) => paired.get(t)?.has(rec.key));
    records.forEach((rec, i) => {
      if (own.some((o) => o.chunkId === rec.chunkId && o.round === rec.round)) {
        return;
      }
      if (!deliveredVerbatimLines(flat, briefless[i])) return;
      const { chunkId: chunk, round: r, digest, key } = rec;
      keys.push({ chunk, round: r, digest, key });
    });
    const opened = t.successfulCallArgs.flatMap((args) =>
      [...args.matchAll(openedKey)].map(keyOf),
    );
    keys.push(
      ...(paired.has(t)
        ? opened.filter((n) => !pairedKeys.has(n.key))
        : opened),
    );
    named.set(t, keys);
  }
  // A launch certifies a record only when it pairs with that record alone
  // AND names no key but that record's. Counting paired records alone let a
  // lost record turn the shortcut this guard exists for — one agent handed
  // several blocks — back into a certificate for the block whose record
  // survived (#10136 R25-1). A launch that certifies nothing still proves
  // heat: the classification walk below counts its yield.
  // 日本語
  // 起動が記録を認証するのは、その記録「だけ」と対応付き、かつその記録以外のキーを指名していない場合に限る。対応付いた記録数だけを
  // 数えていると、記録が 1 つ失われた場合に、このガードが防ぐ近道（1 人のエージェントに複数ブロック）が、記録が残ったブロックについての
  // 認証に戻ってしまった（#10136 R25-1）。何も認証しない起動も熱さは証明する: 下の分類の走査はその指摘を数える。
  const certifiesAlone = (t: AgentRecord): boolean => {
    const own = paired.get(t);
    return own?.size === 1 && (named.get(t) ?? []).every((n) => own.has(n.key));
  };
  // Launches the pairing walk could not tie to a record (#10136 R25-1). A
  // record's write and its read are both best-effort (`recordPrompt`,
  // `readRecordedPrompts`), and a fail-open build prints every chunk whatever
  // the schedule said, so a round can run — its prompt delivered, its return
  // filed — and leave no record for this walk to pair; a delivery the
  // orchestrator altered pairs with nothing either, beside a record that
  // survived. Read as absent, that launch vanished from the chunk's history:
  // a stale dry launch before it read as the latest one, and a lost cold
  // check let a retired chunk skip, and converge, over the yield it filed. So
  // every key a launch names but did not pair with, for a round before the
  // one being built, joins that round's history below — as the yield it
  // filed, or as a member that certified nothing — with its digest, its
  // session and when it returned.
  // 日本語
  // 対応付けの走査が記録に結び付けられなかった起動（#10136 R25-1）。記録の書き込みと読み取りはどちらもベストエフォートであり
  // （recordPrompt、readRecordedPrompts）、fail-open の作成はスケジュールが何と言おうと全チャンクを出力するので、ラウンドが実行され
  // （プロンプトが配送され、戻り値が提出され）ても、この走査が対応付ける記録を残さないことがある。取りまとめ役が改変した配送も、
  // 残った記録の横で何とも対応付かない。存在しないものとして読むと、その起動はチャンクの履歴から消える: それより前の古い dry の起動が
  // 最新として読まれ、失われた冷えた確認によって、引退済みチャンクが自分の提出した指摘を無視して省略・収束してしまう。
  // そこで、作成中のラウンドより前のラウンドについて、起動が指名したが対応付かなかったすべてのキーを、下でそのラウンドの履歴に加える。
  // 提出した指摘として、または何も認証しなかったメンバーとして、ダイジェスト、セッション、戻った時刻とともに。
  const lostLaunches: Array<{
    chunk: number;
    round: number;
    digest: string;
    session: string;
    returnedAt: number;
    yielded: boolean;
    /** The finding a yielded lost launch filed — the witness's subject. （指摘ありの失われた起動が提出した指摘。証人が照合する対象。） */
    filedFile?: string;
  }> = [];
  for (const [t, keys] of named) {
    for (const n of keys) {
      if (n.round >= round || paired.get(t)?.has(n.key)) continue;
      // A key whose record is on disk but older than the plan belongs to a
      // dead attempt at the same plan path, and so does a late transcript
      // naming it: the record fence reads that record as absent, not lost. A
      // retry whose rewrite of that record failed hides its own launch here,
      // which takes the dead attempt and the failed write together.
      // 日本語
      // 記録がディスクにあるが計画より古いキーは、同じ計画パスでの失敗した試行のものであり、それを指名する遅れたトランスクリプトも同様:
      // 記録の境界はその記録を「失われた」ではなく「存在しない」と読む。その記録の書き直しに失敗した再試行は、自分の起動をここで隠すことになるが、
      // それは失敗した試行と失敗した書き込みが重なった場合である。
      try {
        if (statSync(recordedPromptPath(planPath, n.key)).mtimeMs < since) {
          continue;
        }
      } catch {
        // No record on disk: lost, or never written — the case read here. （ディスクに記録がない: 失われたか、書かれなかった。ここで扱うのはこの場合。）
      }
      // What it returned: a yield counts as one and outranks a dry sibling of
      // its round in the fold, as any yield does. Its quotation guard reads
      // the list the CLI filed under the key's own round and digest, spelled
      // as `findingsFileFor` spells it (a drift reads an empty list, which only
      // costs audits), never a pointer the delivered text could steer; a list
      // that is not on disk reads as empty, which counts a quotation as a
      // filing. Nothing it returned can certify dry: it proves no territory.
      // 日本語
      // 何を返したか: 指摘ありは 1 件として数え、他のすべての指摘と同様に、統合の際に同じラウンドの dry の兄弟より優先する。
      // 引用ガードは、CLI がキー自身のラウンドとダイジェストの下に保存した一覧を読む（findingsFileFor と同じ綴り。綴りがずれると空の一覧を
      // 読むが、それは監査の費用が増えるだけ）。配送されたテキストが誘導できるポインターは決して使わない。ディスクにない一覧は空として読み、
      // 引用を提出として数える。それが返したものは何も dry を認証できない: どのテリトリーも証明しないからである。
      let list = '';
      try {
        list = readFileSync(
          findingsFilePath(
            planPath,
            `reverse-audit--round-${n.round}--${n.digest}`,
          ),
          'utf8',
        );
      } catch {
        // No list on disk: every file line reads as a filing. （ディスクに一覧がない: すべてのファイル行を提出として読む。）
      }
      // 【補足】テリトリーは空配列（[]）、指摘一覧の読み取りは true として分類する。ここで知りたいのは yielded かどうかだけである。
      const lostClassification = classifyReturn(t, [], list, true);
      lostLaunches.push({
        chunk: n.chunk,
        round: n.round,
        digest: n.digest,
        session: t.recordedSession,
        returnedAt: t.mtimeMs,
        yielded: lostClassification.outcome === 'yielded',
        filedFile: lostClassification.filedFile,
      });
    }
  }
  // Every record's classifications AND the bar each uncertified one fell
  // at: a record no transcript matches reads `no matching transcript`; one
  // whose only matches cannot certify it alone reads `launch matched multiple
  // records` or `launch named several blocks`; one a transcript certifies
  // carries the classifier's own bar. These are what the round's diagnostic
  // names when a chunk that looked certifiable never retires (#9206) — the
  // refusal is the same fail-toward-audit refusal it always was, only no
  // longer silent.
  // 日本語
  // 各記録の分類結果と、認証されなかったものそれぞれが落ちた基準: どのトランスクリプトとも一致しない記録は `no matching transcript`、
  // 一致したものが単独では認証できない記録は `launch matched multiple records` または `launch named several blocks`、
  // トランスクリプトが認証する記録は分類器自身の基準を持つ。認証できそうに見えたチャンクが引退しないとき、ラウンドの診断が名指しするのはこれらである（#9206）。
  // 拒否は従来どおり監査側へ倒れる拒否で、ただもう黙っていないだけである。
  const classificationsByRecord: Classification[][] = [];
  const failuresByRecord: CertificationFailure[][] = [];
  /** The transcript of each classification, index for index. （各分類に対応するトランスクリプト。添字が一対一で対応する。） */
  const returnsByRecord: AgentRecord[][] = [];
  /** The launches that could not certify a record alone. （単独では記録を認証できなかった起動。） */
  const ambiguousByRecord: AgentRecord[][] = [];
  matchesByRecord.forEach((matches, i) => {
    // The findings-read fact rides INTO the classification and gates only
    // the dry branch there: applied out here as a filter it also
    // suppressed filed YIELDS, flipping a round to dry and retiring a
    // chunk that had a live finding. The POINTER was extracted once from
    // the RAW prompt by the same call `findingsListFor` uses: extracting
    // again from trim-normalized lines asks the same question under a
    // different normalization, and trimming defeats the `^…$` anchors
    // that reject indented quotations.
    // 日本語
    // 指摘一覧を読んだという事実は分類の「中に」渡し、そこで dry の分岐だけにゲートをかける: ここ（外側）でフィルターとして適用すると、
    // 提出された指摘まで抑え込み、ラウンドを dry に反転させて、有効な指摘のあるチャンクを引退させてしまった。ポインターは findingsListFor と
    // 同じ呼び出しで「生の」プロンプトから 1 回だけ抽出した: trim で正規化した行から再抽出すると、同じ問いを別の正規化で問うことになり、
    // trim はインデントした引用を拒否する `^…$` のアンカーを無効にしてしまう。
    const classify = (t: AgentRecord): Classification =>
      classifyReturn(
        t,
        records[i].territory,
        records[i].findings,
        readFindingsPointer(t, records[i].pointer),
      );
    const unique = matches.filter(certifiesAlone);
    const shared = matches.filter((t) => !certifiesAlone(t));
    // A launch that certifies nothing still proves heat (#10136 R25-1): a
    // yield it filed joins this record's fold, so a dry relaunch of the same
    // record cannot decide the round over it. Anything short of a yield
    // certifies nothing.
    // 日本語
    // 何も認証しない起動も熱さは証明する（#10136 R25-1）: それが提出した指摘はこの記録の統合に加わるので、同じ記録の dry の再起動が
    // それを押し切ってラウンドを決めることはできない。指摘未満のものは何も認証しない。
    const heat = shared.filter((t) => classify(t).outcome === 'yielded');
    const classifications: Classification[] = [
      ...unique.map(classify),
      ...heat.map(
        (): Classification => ({ outcome: 'yielded', failure: null }),
      ),
    ];
    classificationsByRecord.push(classifications);
    returnsByRecord.push([...unique, ...heat]);
    // A launch that does not certify its record alone certifies none of the
    // records it touches. `recover-findings` refuses one that matched several
    // records the same way, so across a resume whatever it filed may never
    // reach the list: it rides as a return that was not dry.
    // 日本語
    // 自分の記録を単独で認証しない起動は、それが触れるどの記録も認証しない。recover-findings も複数の記録に一致した起動を同じように拒否するので、
    // 再開をまたぐと、それが提出したものは一覧に届かないかもしれない: dry でない戻り値として扱う。
    ambiguousByRecord.push(shared);
    if (classifications.some((c) => c.outcome === 'dry')) {
      // The record certified dry, so its failures have nothing left to
      // explain; a yield beside the dry outranks it in the fold and explains
      // its own heat.
      // 日本語
      // 記録は dry と認証されたので、その失敗にはもう説明すべきことがない。dry の横の指摘は統合で dry より優先し、自分自身の熱さを説明する。
      failuresByRecord.push([]);
      return;
    }
    const failures: CertificationFailure[] = [];
    if (matches.length === 0) failures.push('no matching transcript');
    for (const t of shared) {
      failures.push(
        (paired.get(t)?.size ?? 0) > 1
          ? 'launch matched multiple records'
          : 'launch named several blocks',
      );
    }
    for (const c of classifications) {
      if (c.failure !== null) failures.push(c.failure);
    }
    failuresByRecord.push(failures);
  });

  // chunk id → prior round → every outcome that round's records produced,
  // plus the certification failures behind its unknowns. A record with no
  // certifying transcript and no yield (a blank partial write, an undelivered
  // build, a launch that cannot certify it alone and filed nothing)
  // contributes no outcome to the fold, and a round of only such records
  // classifies `unknown`: the round was scheduled for this chunk, and nothing
  // proves it dry. The narrowing still counts such a record as an uncertified
  // member (`memberOutcomes`, `heldSessions`), and every block a launch names
  // but did not pair with joins its round too.
  //
  // 日本語
  // チャンク ID → 過去のラウンド → そのラウンドの記録が生んだすべての結果、および unknown の背後にある認証の失敗。
  // 認証するトランスクリプトも指摘もない記録（空の部分的な書き込み、配送されなかった作成、単独で認証できず何も提出しなかった起動）は
  // 統合に結果を加えず、そのような記録だけのラウンドは unknown に分類される: そのラウンドはこのチャンクのためにスケジュールされ、dry を証明するものは何もない。
  // 絞り込みはそのような記録も認証されていないメンバーとして数え（memberOutcomes、heldSessions）、起動が指名したが対応付かなかったすべての
  // ブロックもそのラウンドに加わる。
  //
  // 【補足】Map<チャンクID, Map<ラウンド番号, エントリ>> の 2 段の Map（Java の Map<Integer, Map<Integer, Entry>> と同じ）。
  const history = new Map<
    number,
    Map<
      number,
      {
        outcomes: AuditOutcome[];
        failures: CertificationFailure[];
        /** The findings-list digests this round's launches were built on. （このラウンドの起動が作成の基にした指摘一覧のダイジェスト。） */
        digests: Set<string>;
        /**
         * The sessions of this round's returns that were not dry (a launch
         * that certified nothing, or left no record, included), and of its
         * dry receipts — the resume rule in the narrowing branch.
         *
         * 日本語
         * このラウンドの dry でない戻り値（何も認証しなかった起動や記録を残さなかった起動を含む）のセッションと、dry 受領文のセッション。
         * 絞り込みの分岐での再開規則に使う。
         */
        heldSessions: Set<string>;
        drySessions: Set<string>;
        /**
         * When this round's first record was built, and when its latest
         * return that was not dry was written — the clock in the narrowing
         * branch.
         *
         * 日本語
         * このラウンドの最初の記録が作成された時刻と、最新の dry でない戻り値が書かれた時刻。絞り込みの分岐での時系列判定に使う。
         */
        builtAt: number;
        heldReturnedAt: number;
        /**
         * One outcome per audit MEMBER of the round. The round-level fold
         * above hides these — `mergeOutcomes` folds `['unknown', 'dry']` to
         * `'dry'` — and the narrowing branch needs them: a launch holding one
         * dry receipt beside an uncertified sibling is not a launch that
         * certified the territory (#10136 R20-2). A record with no
         * certifying transcript and no yield is a member too — it names no
         * outcome of its own, and the round was still scheduled for it.
         *
         * 日本語
         * ラウンドの監査「メンバー」ごとに 1 つの結果。上のラウンド単位の統合はこれを隠す（mergeOutcomes は ['unknown', 'dry'] を 'dry' に畳む）が、
         * 絞り込みの分岐はこれを必要とする: 認証されていない兄弟の横に dry 受領文を 1 つ持つ起動は、テリトリーを認証した起動ではない（#10136 R20-2）。
         * 認証するトランスクリプトも指摘もない記録もメンバーである: 自分の結果は持たないが、ラウンドはそのためにスケジュールされた。
         */
        memberOutcomes: AuditOutcome[];
        /**
         * The filed files of this round's yielded members — the lines a
         * later launch's list must carry (#10136 R26-1).
         *
         * 日本語
         * このラウンドの指摘ありメンバーが提出したファイル。後の起動の一覧が含んでいなければならない行（#10136 R26-1）。
         */
        filedFiles: Set<string>;
      }
    >
  >();
  // 【補足】entryFor は 2 段の Map から該当エントリを取り出し、なければ初期値で作って登録する（Java の computeIfAbsent に相当）。
  // builtAt の初期値 Infinity と heldReturnedAt の初期値 -Infinity は、それぞれ Math.min / Math.max の単位元。
  const entryFor = (chunkId: number, r: number) => {
    let byRound = history.get(chunkId);
    if (!byRound) {
      byRound = new Map();
      history.set(chunkId, byRound);
    }
    let entry = byRound.get(r);
    if (!entry) {
      entry = {
        outcomes: [],
        failures: [],
        digests: new Set<string>(),
        heldSessions: new Set<string>(),
        drySessions: new Set<string>(),
        builtAt: Infinity,
        heldReturnedAt: -Infinity,
        memberOutcomes: [],
        filedFiles: new Set<string>(),
      };
      byRound.set(r, entry);
    }
    return entry;
  };
  records.forEach((rec, i) => {
    const entry = entryFor(rec.chunkId, rec.round);
    entry.outcomes.push(...classificationsByRecord[i].map((c) => c.outcome));
    entry.failures.push(...failuresByRecord[i]);
    for (const c of classificationsByRecord[i]) {
      if (c.filedFile !== undefined) entry.filedFiles.add(c.filedFile);
    }
    if (classificationsByRecord[i].length === 0) {
      // A record with no certifying transcript and no yield: nothing proves
      // it dry, and the round was scheduled for it — an uncertified member,
      // not an absent one. `outcomes` is left alone, so the round's fold is
      // unchanged by it; the narrowing reads the member.
      // 日本語
      // 認証するトランスクリプトも指摘もない記録: dry を証明するものはなく、ラウンドはそのためにスケジュールされた。存在しないメンバーではなく、
      // 認証されていないメンバーである。outcomes には触れないのでラウンドの統合は変わらず、絞り込みがメンバーを読む。
      entry.memberOutcomes.push('unknown');
    } else {
      entry.memberOutcomes.push(
        ...classificationsByRecord[i].map((c) => c.outcome),
      );
    }
    entry.digests.add(rec.digest);
    entry.builtAt = Math.min(entry.builtAt, rec.builtAt);
    const hold = (t: AgentRecord) => {
      entry.heldSessions.add(t.recordedSession);
      entry.heldReturnedAt = Math.max(entry.heldReturnedAt, t.mtimeMs);
    };
    classificationsByRecord[i].forEach((c, j) => {
      const t = returnsByRecord[i][j];
      if (c.outcome === 'dry') entry.drySessions.add(t.recordedSession);
      else hold(t);
    });
    ambiguousByRecord[i].forEach(hold);
    // …and it is a member of the round that certified nothing: beside a dry
    // relaunch of the same record it may still carry a filing that never
    // merged, so the launch it belongs to is not dry in every member. (A
    // record with no classification already counts as one `unknown` above.)
    // 日本語
    // …さらに、それは何も認証しなかったラウンドのメンバーでもある: 同じ記録の dry の再起動の横で、マージされなかった提出を持っているかもしれないので、
    // それが属する起動はすべてのメンバーで dry とは言えない（分類のない記録は上で既に unknown 1 件として数えている）。
    if (
      ambiguousByRecord[i].length > 0 &&
      classificationsByRecord[i].length > 0
    ) {
      entry.memberOutcomes.push('unknown');
    }
  });
  // …and every block a launch names but did not pair with, a member of that
  // block's round (#10136 R25-1): a yield joins the fold as any yield does, and
  // a launch that filed nothing adds no outcome but names its failure.
  // 日本語
  // …そして、起動が指名したが対応付かなかったすべてのブロックは、そのブロックのラウンドのメンバーになる（#10136 R25-1）:
  // 指摘ありは他の指摘と同じく統合に加わり、何も提出しなかった起動は結果を加えず、失敗の名前だけを加える。
  for (const lost of lostLaunches) {
    const entry = entryFor(lost.chunk, lost.round);
    if (lost.yielded) entry.outcomes.push('yielded');
    else entry.failures.push('launch not paired with the record of its block');
    entry.memberOutcomes.push(lost.yielded ? 'yielded' : 'unknown');
    if (lost.filedFile !== undefined) entry.filedFiles.add(lost.filedFile);
    entry.digests.add(lost.digest);
    entry.heldSessions.add(lost.session);
    entry.heldReturnedAt = Math.max(entry.heldReturnedAt, lost.returnedAt);
  }

  const due: number[] = [];
  const coldChecks: number[] = [];
  const skipped: RetiredChunk[] = [];
  const narrowed: Array<{ chunkId: number; dryRound: number }> = [];
  const diagnostics: string[] = [];
  // 【補足】ここからチャンクごとの判定ループ。各チャンクについて (1) 修正監査の絞り込み → (2) 引退していなければ毎ラウンド対象（+ 診断行）→
  // (3) 引退済みなら偶数ラウンドで冷えた確認、奇数ラウンドで省略、の順に決める。
  for (const chunkId of chunkIds) {
    const audits = [...(history.get(chunkId)?.entries() ?? [])]
      .map(([r, entry]) => ({
        round: r,
        outcome: mergeOutcomes(entry.outcomes),
        failures: entry.failures,
        digests: [...entry.digests],
        heldSessions: [...entry.heldSessions],
        drySessions: [...entry.drySessions],
        builtAt: entry.builtAt,
        heldReturnedAt: entry.heldReturnedAt,
        memberOutcomes: entry.memberOutcomes,
        filedFiles: [...entry.filedFiles],
      }))
      .sort((a, b) => a.round - b.round);
    // The posture narrowing, ruled before retirement so a non-delta chunk
    // never earns a cold-check slot the posture does not run.
    //
    // The bar is ORDER, never the findings list's rendering (#10136 R20-3).
    // One dry receipt prices a chunk out only when it cannot have been built
    // before an earlier yield's or uncertified receipt's findings entered the
    // cumulative list, and the loop fixes that order itself: findings merge
    // unconditionally before every round build, and the one exception is the
    // convergence pair, whose two rounds are built together against one list
    // (SKILL.md Step 5). So the unit is the LAUNCH. A dry receipt counts only
    // when every member of its launch is dry — a dry pair member beside a
    // yielding or uncertified partner, or a dry relaunch beside its round's
    // uncertified sibling, was built before what they filed (#10136 R17-1,
    // R20-2) — and every non-dry return of an earlier launch that came back
    // before the dry launch was built is, by that order, already on the list
    // it was built against.
    //
    // Eight review rounds of reading the list instead — its entry set, the
    // locations a return filed, the quotation a return made — each found a
    // rendering (a re-wrapped list, a range, an aggregate, a `./` prefix, a
    // second finding at one location) where a misreading GRANTED the
    // narrowing. Order has no rendering. The one list fact kept is exact
    // bytes: an earlier round with a member not certified dry, whose findings
    // digest is also one of the dry launch's, says the merge between them
    // never ran, and it only ever keeps the chunk in the wave. So does the
    // clock below, for a return that came back after the dry launch was
    // built.
    //
    // The order is the LIVE orchestrator's, though: it merges the returns it
    // received. A resumed session receives the interrupted attempt's returns
    // only through `recover-findings`, whose bar (brief opened, findings list
    // read, diff read) is stricter than this module's scan — so every return
    // on record that was not dry (a yield, or an `unknown` that may carry a
    // filing the quotation guard refused) must share ONE stamped session with
    // every dry receipt of the latest launch, or it holds the narrowing. The
    // session boundary is exact; a second copy of recovery's bar here would
    // be one more re-implementation to drift.
    // 日本語
    // 姿勢による絞り込み。引退より前に判定するので、delta 以外のチャンクが、姿勢が実行しない冷えた確認の枠を得ることはない。
    //
    // 基準は「順序」であり、指摘一覧の表記では決してない（#10136 R20-3）。1 つの dry 受領文がチャンクを外せるのは、それが、より前の指摘や
    // 認証されなかった受領文の指摘が累積の一覧に入る「前に」作られたはずがない場合だけで、その順序はループ自身が固定する: 指摘は各ラウンドの
    // 作成前に無条件にマージされ、唯一の例外は 2 つのラウンドが 1 つの一覧に対して同時に作られる収束ペアである（SKILL.md ステップ 5）。
    // したがって単位は「起動」である。dry 受領文を数えるのは、その起動の全メンバーが dry の場合だけで（指摘ありまたは認証されていない相方の横の
    // dry のペアメンバーや、ラウンドの認証されていない兄弟の横の dry の再起動は、それらが提出したものより前に作られた。#10136 R17-1、R20-2）、
    // dry の起動が作られる前に戻った、より前の起動の dry でない戻り値は、その順序により、起動が作られた一覧に既に入っている。
    //
    // 代わりに一覧を読む方法（項目の集合、戻り値が提出した位置、戻り値の引用）を 8 回のレビューラウンドで試したが、そのたびに、読み違いが
    // 絞り込みを「許可してしまう」表記（折り返した一覧、範囲、集約、`./` 接頭辞、同じ位置の 2 つ目の指摘）が見つかった。順序には表記がない。
    // 残した一覧の事実は正確なバイト列だけである: dry と認証されていないメンバーを持つより前のラウンドの指摘ダイジェストが、dry の起動のものと
    // 一致するなら、その間のマージは実行されなかったことを意味し、それはチャンクをウェーブに留める方向にしか働かない。dry の起動の作成後に
    // 戻った戻り値についての下の時刻判定も同様である。
    //
    // ただし順序は「稼働中の」取りまとめ役のものである: それは受け取った戻り値をマージする。再開したセッションは中断した試行の戻り値を
    // recover-findings を通じてしか受け取らず、その基準（指示書を開いた、指摘一覧を読んだ、差分を読んだ）はこのモジュールの走査より厳しい。
    // そのため、記録上のすべての dry でない戻り値（指摘あり、または引用ガードが拒否した提出を含み得る unknown）は、最新の起動のすべての
    // dry 受領文と「1 つの」スタンプ付きセッションを共有しなければならず、さもなければ絞り込みを止める。セッションの境界は正確であり、
    // 復旧の基準をここに複製すると、ずれ得る再実装がまた 1 つ増えるだけである。
    //
    // 【補足】絞り込みが成立する条件（すべて満たすときだけ narrowed に入れる）:
    // launchDry（最新起動の全メンバーが dry）、!unmerged（マージ漏れの痕跡なし）、!acrossResume（セッションをまたいでいない）、
    // !lateReturn（最新起動の作成後に戻った非 dry なし）、!partialMerge（部分マージの痕跡なし）。
    // `narrowing != null` は null と undefined の両方を除外する（`!=` の緩い比較をこの用途で使う JS の慣用）。
    if (narrowing != null && !narrowing.deltaChunkIds.has(chunkId)) {
      const latest = audits[audits.length - 1];
      if (latest !== undefined && latest.outcome === 'dry') {
        const launch = launchOf(latest.round);
        const members = audits.filter((a) => launchOf(a.round) === launch);
        const launchDry = members.every((a) =>
          a.memberOutcomes.every((o) => o === 'dry'),
        );
        const unmerged = audits.some(
          (a) =>
            launchOf(a.round) < launch &&
            // Member-level, like the launch bar: a round folded dry beside an
            // uncertified member may still hold a filing that never merged.
            // A round dry in every member changes nothing on the list, so
            // sharing its bytes is the ordinary case, not a skipped merge.
            // 日本語
            // 起動の基準と同じくメンバー単位で見る: 認証されていないメンバーの横で dry に畳まれたラウンドは、マージされなかった提出を
            // まだ持っているかもしれない。全メンバーが dry のラウンドは一覧に何も変化を与えないので、そのバイト列を共有するのは
            // マージの省略ではなく普通のことである。
            a.memberOutcomes.some((o) => o !== 'dry') &&
            a.digests.some((d) => members.some((m) => m.digests.includes(d))),
        );
        const launchSessions = new Set(members.flatMap((m) => m.drySessions));
        // When any return on record was not dry, it and every dry receipt of
        // the latest launch must share ONE stamped session: a launch whose
        // dry receipts span two sessions, or a return no session stamped,
        // cannot show that the live merge covered it. An all-dry history
        // filed nothing and needs no merge.
        // Every round, not only earlier launches: a return inside the latest
        // launch that was not dry already fails `launchDry`.
        // 日本語
        // 記録上に dry でない戻り値が 1 つでもあれば、それと最新の起動のすべての dry 受領文は 1 つのスタンプ付きセッションを共有しなければならない:
        // dry 受領文が 2 つのセッションにまたがる起動や、どのセッションもスタンプしていない戻り値は、稼働中のマージがそれを含んだことを示せない。
        // すべて dry の履歴は何も提出しておらず、マージは要らない。
        // より前の起動だけでなく全ラウンドを見る: 最新の起動の中の dry でない戻り値は既に launchDry で落ちている。
        const acrossResume = audits.some((a) =>
          a.heldSessions.some(
            (s) => s === '' || [...launchSessions].some((d) => d !== s),
          ),
        );
        // The clock tells the same order from the other side: a return that
        // was not dry, written after the latest launch's first record was
        // built, cannot be on the list that launch was built against — a
        // block of an earlier round launched again inside a later wave pairs
        // with its own old record, on a digest the dry launch does not share.
        // 日本語
        // 時刻は同じ順序を反対側から示す: 最新の起動の最初の記録が作られた後に書かれた dry でない戻り値は、その起動が作られた一覧に入っているはずがない。
        // 後のウェーブの中で再起動された、より前のラウンドのブロックは、dry の起動とは共有しないダイジェストで、自分の古い記録と対応付く。
        const launchBuiltAt = Math.min(...members.map((m) => m.builtAt));
        const lateReturn = audits.some(
          (a) => launchOf(a.round) < launch && a.heldReturnedAt > launchBuiltAt,
        );
        // The partial-merge witness (#10136 R26-1) — refusal only, never a
        // grant. `unmerged`'s byte comparison detects a TOTAL merge skip; a
        // partial one (the live orchestrator merged some of a round's
        // returns and dropped one) always changes the bytes, so the
        // tripwire stays false and the narrowing would be granted over a
        // finding that never reached any list. The merge is a prose
        // instruction to the model (SKILL.md Step 5), not a mechanism, so
        // prove it on the one artifact the merge wrote: the findings file
        // the dry launch was built from. For each earlier round with a
        // yielded member, the list a member of this launch was built from
        // — read from the file the CLI filed under that launch's own round
        // and digest, the same call the lost-launch path makes, never a
        // pointer a delivered text could steer — must carry the yield's
        // filed `**File:**` line (the membership test `classifyReturn`
        // already applies). A misreading can only refuse, which is the
        // direction this module states for itself; a file absent from disk
        // is no evidence either way, so the check skips it and today's
        // rules stand.
        // 日本語
        // 部分マージの証人（#10136 R26-1）。拒否だけに使い、許可には決して使わない。unmerged のバイト比較が検出するのはマージの「全面的な」省略である。
        // 部分的な省略（稼働中の取りまとめ役があるラウンドの戻り値の一部をマージし、1 つを落とした）は必ずバイト列を変えるので、仕掛けは false のままで、
        // どの一覧にも届かなかった指摘を無視して絞り込みが許可されてしまう。マージはモデルへの文章の指示（SKILL.md ステップ 5）であって仕組みではないので、
        // マージが書いた唯一の成果物、つまり dry の起動が作られた指摘ファイルで証明する。指摘ありのメンバーを持つより前の各ラウンドについて、
        // この起動のメンバーが作られた一覧（CLI がその起動自身のラウンドとダイジェストで保存したファイルから読む。失われた起動の経路と同じ呼び出しで、
        // 配送テキストが誘導できるポインターは決して使わない）は、その指摘が提出した `**File:**` 行を含んでいなければならない
        // （classifyReturn が既に適用している所属判定）。読み違いは拒否にしかならず、それはこのモジュールが自ら述べる方向である。
        // ディスクにないファイルはどちらの証拠にもならないので、確認はそれを飛ばし、現行の規則がそのまま適用される。
        const launchLists: string[] = [];
        for (const m of members) {
          for (const d of m.digests) {
            try {
              launchLists.push(
                readFileSync(
                  findingsFilePath(
                    planPath,
                    `reverse-audit--round-${m.round}--${d}`,
                  ),
                  'utf8',
                ),
              );
            } catch {
              // Not on disk: no evidence either way. （ディスクにない: どちらの証拠にもならない。）
            }
          }
        }
        const partialMerge =
          launchLists.length > 0 &&
          audits.some(
            (a) =>
              launchOf(a.round) < launch &&
              a.filedFiles.some((f) =>
                launchLists.some((l) => !l.includes(`**File:** ${f}`)),
              ),
          );
        if (
          launchDry &&
          !unmerged &&
          !acrossResume &&
          !lateReturn &&
          !partialMerge
        ) {
          narrowed.push({ chunkId, dryRound: latest.round });
          continue;
        }
      }
    }
    const lastTwo = audits.slice(-2);
    const retired =
      lastTwo.length === 2 && lastTwo.every((a) => a.outcome === 'dry');
    if (!retired) {
      // Hot — including a chunk with no history at all, one whose latest
      // receipt was a whiff, and one whose cold check yielded.
      // 日本語
      // 熱い: 履歴がまったくないチャンク、最新の受領文が空振りだったチャンク、冷えた確認で指摘が出たチャンクを含む。
      due.push(chunkId);
      // The diagnostic the silent never-retire loop never printed (#9206):
      // a chunk with two audits on record that NEITHER yielded NOR retired
      // failed certification somewhere — name the bar, round by round. A
      // yield explains its own heat, and one audit is still establishing
      // its record; both stay quiet.
      // 日本語
      // 黙ったまま引退しないループが一度も出さなかった診断（#9206）: 記録上に 2 回の監査があり、指摘も引退もしなかったチャンクは、
      // どこかで認証に失敗している。その基準をラウンドごとに名指しする。指摘ありは自分の熱さを説明し、監査 1 回はまだ実績を作っている途中なので、
      // どちらも何も出さない。
      // 【補足】出力例: `chunk 3 — round 4: receipt clause too thin; round 5: no read of the diff`
      const certifiable =
        lastTwo.length === 2 && lastTwo.every((a) => a.outcome !== 'yielded');
      if (certifiable) {
        const roundNotes = lastTwo
          .filter((a) => a.outcome === 'unknown')
          .map((a) => {
            const reasons = [...new Set(a.failures)];
            return (
              `round ${a.round}: ` +
              (reasons.length > 0 ? reasons.join(', ') : 'uncertified')
            );
          });
        if (roundNotes.length > 0) {
          diagnostics.push(`chunk ${chunkId} — ${roundNotes.join('; ')}`);
        }
      }
      continue;
    }
    // Cold checks land on ONE global parity — the even rounds — not on the
    // chunk's own certificate parity. Per-chunk anchors never re-align: a
    // chunk dry in rounds 2,3 (last dry round odd) beside one dry in 1,2
    // (even) cold-checks on opposite rounds forever, the all-retired
    // CONVERGED exit can never fire, and the loop always runs to the cap —
    // on exactly the staggered large-PR shape retirement exists for. A
    // certificate that completes on an odd last-dry round simply takes its
    // first cold check one round sooner; after that every retired chunk
    // skips and cold-checks together, and convergence is reachable again.
    // 日本語
    // 冷えた確認は、チャンク自身の認証の偶奇ではなく、「1 つの全体の偶奇」（偶数ラウンド）に置く。チャンクごとの起点では二度と揃わない:
    // ラウンド 2,3 で dry（最後の dry が奇数）のチャンクと 1,2 で dry（偶数）のチャンクは、永遠に反対のラウンドで冷えた確認を行い、
    // 全チャンク引退による収束（CONVERGED）の出口が決して発火せず、ループは常に上限まで回る。それが起きるのは、引退が想定する、
    // ずれのある大規模 PR の形でこそである。最後の dry が奇数ラウンドで完成した認証は、最初の冷えた確認を 1 ラウンド早く受けるだけで、
    // それ以降はすべての引退済みチャンクが一緒に省略と冷えた確認を行い、収束に再び到達できる。
    if (round % 2 === 0) {
      due.push(chunkId);
      coldChecks.push(chunkId);
    } else {
      skipped.push({
        chunkId,
        dryRounds: [lastTwo[0].round, lastTwo[1].round],
        // The next even round — this branch only runs on odd rounds, so
        // that is always round + 1. Whether the cap allows it is the note
        // composer's question, not the schedule's: the plan's cap
        // (`reverseAuditRoundCap` in budget.ts, floored at the huge-diff
        // tier's 3) is what the admission gate enforces.
        // 日本語
        // 次の偶数ラウンド。この分岐は奇数ラウンドでしか実行されないので、常に round + 1 になる。上限がそれを許すかは注記を作る側の問題で
        // あってスケジュールの問題ではない: 受理ゲートが強制するのは計画の上限（budget.ts の reverseAuditRoundCap。巨大差分の段階の 3 が下限）である。
        nextColdCheck: round + 1,
      });
    }
  }

  return {
    due,
    coldChecks,
    skipped,
    narrowed,
    // An empty `chunkIds` empties `due` vacuously — nothing was ever under
    // audit, so nothing has proven itself cold. `runAllChunks` refuses a
    // chunkless plan long before scheduling, but this function is exported,
    // and convergence is an exit-5 termination rule: it must not be
    // reachable from nothing. A narrowed-out chunk does not block
    // convergence: leaving the wave is what the posture ruled for it, and
    // the note that discloses the narrowing is the record of the trade.
    // 日本語
    // 空の chunkIds は due を空虚に空にする。何も監査下になかったので、何も冷えていると証明していない。runAllChunks はスケジュールよりずっと前に
    // チャンクのない計画を拒否するが、この関数はエクスポートされており、収束は exit 5 で終了する規則なので、何もないところから到達できてはならない。
    // 絞り込みで外されたチャンクは収束を妨げない: ウェーブを離れることは姿勢がそのチャンクに下した判定であり、絞り込みを開示する注記がその
    // トレードオフの記録である。
    converged: chunkIds.length > 0 && due.length === 0,
    diagnostics,
  };
}
