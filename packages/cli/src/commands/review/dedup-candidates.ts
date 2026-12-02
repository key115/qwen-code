/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The pre-verify carried-ledger dedup (issue #10105).
//
// On a re-review round the Step 3 finders re-derive findings earlier rounds
// already reported, and every one of them used to ride a Step 4 verify shard
// before the posting layer dropped it as a duplicate — the most expensive
// point in the pipeline, repeated every round for as long as the original
// threads stay open (measured on PR #9729: rounds 12 and 13 confirmed 7 and 8
// already-reported Suggestions each, all verified first). This command is the
// mechanical step between the finder union and the verify shard: it matches
// the pooled candidates against the carried ledger — the prev-ledger side
// file's posted work list, plus the previous round's saved findings
// artifact's deferral entries when that artifact exists on this machine AND
// is from the side file's own round — and drops a match before any verifier
// is spent on it. In the spirit of #7751's
// script-lint gate, the model is out of the matching loop: the report it
// writes is what the orchestrator shards from and what `compose-review`
// reads to disclose the set-aside count.
//
// The matching is deliberately conservative. A false NEGATIVE costs nothing
// new — the candidate rides to verification and the posting layer's
// duplicate drop remains the backstop, exactly the status quo — while a
// false POSITIVE would silently lose a genuinely new finding before any
// stage could recover it. So a drop requires the same file, anchor
// proximity when both sides carry a line, and high claim similarity — and a
// Critical candidate is never dropped against a non-Critical entry, so an
// escalation always reaches verification. A dropped candidate's claim is
// not lost either way: a matched posted finding is a ledger entry Step 6
// still rules on against the code (the ruling never leans on this drop),
// and a matched deferral stays on the standing deferral record.
//
// Trust shape: the side file is recovered from the posted review body,
// another account's writable surface. A planted entry can therefore divert a
// matching candidate from the verify shard — but the entry it matched is
// then ruled by Step 6 against the code like any carried finding, so the
// claim degrades to ruling rigor rather than disappearing, and the severity
// guard keeps a planted Suggestion from touching any Critical candidate.
// 検証の前に過去ラウンドの台帳と候補を照合して重複を除く（#10105）。
// 再レビューの Step 3 では以前報告した指摘が再び見つかる。
// 従来はそれぞれに最も費用の高い Step 4 の検証を済ませてから投稿直前に重複として外し、元スレッドが開いている間は毎回繰り返していた。
// PR #9729 の第12・13ラウンドでは、それぞれ既出の Suggestion 7件・8件をすべて検証していた。
// このコマンドは発見担当の候補をまとめてから検証担当へ分けるまでに、前回台帳の補助ファイルにある投稿済み一覧と照合する。
// さらに、前ラウンドが保存した指摘成果物がこのマシンにあり、かつそれが補助ファイルと同じラウンドのものであれば、その保留項目とも照合する。
// 一致した候補は検証前に除く。
// #7751 の script-lint と同じく照合判断をモデルに任せず、出力レポートをオーケストレーターの分割と compose-review の除外件数の表示に使う。
// 保守的に照合し、重複を取りこぼしても従来どおり検証と投稿時の除外に回す。
// 新しい指摘を誤って除くと取り戻せないため、同一ファイル・双方に行があれば近いアンカー・指摘内容の高い類似度を求める。
// Critical は非 Critical の項目との一致では落とさず、重要度の引き上げを検証へ送る。
// 投稿済みなら Step 6 がこの除外と独立して台帳をコードに照らして判定し、保留ならその記録が残る。
// 補助ファイルの元は他アカウントも変更できる投稿本文で、書き加えた項目が候補を検証から外す可能性はあるが、その項目自体は他の指摘同様 Step 6 でコードと照合するため、確認の厳密さが変わっても主張は消えない。
// Suggestion の項目で Critical を落とすこともない。

// 【補足】このファイルの役割: `qwen review dedup-candidates` サブコマンドの実装。
// - 登録元: packages/cli/src/commands/review.ts（dedupCandidatesCommand）。オーケストレーター LLM が
//   Step 4 で発見担当（finder）の候補を統合した後、検証担当用の分割ファイルを書く前に、候補 JSON と計画 JSON を渡して実行する
//   （手順は packages/core/src/skills/bundled/review/SKILL.md に記載）。
// - 入力: 計画（plan）と同じディレクトリの `qwen-review-pr-<n>-prev-ledger.json`（前回台帳の補助ファイル）と、
//   `.qwen/reviews/` に保存された前回の指摘成果物（findings artifact、保留 D 項目のみ使用）。
// - 出力: `qwen-review-pr-<n>-ledger-dedup.json`（LedgerDedupReport）。kept は検証の分担に、
//   dropped は compose-review.ts の ledgerDedupFacts() 経由で投稿本文の「検証前に除外した件数」表示に使う。
// - 台帳の型や検査関数は lib/ledger.ts、差分ハッシュは script-lint.ts の diffHashOf()（SHA-256）を使う。

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { CommandModule } from 'yargs';
import {
  LEDGER_ID_SHAPE,
  isLedgerFinding,
  isStandInName,
  normalizeLedgerFinding,
  parseLedger,
  type Ledger,
  type LedgerFinding,
} from './lib/ledger.js';
import { isPositivePrNumber } from './lib/roster.js';
import { diffHashOf } from './script-lint.js';
import { writeStderrLine, writeStdoutLine } from '../../utils/stdioHelpers.js';

/**
 * A deferred finding's id in the findings artifact (`D<round>-<n>` — Step 6's
 * "one finding, one name" rule gives deferrals their own sequence so the `R`
 * counter keeps predicting `buildLedger`). The artifact is the only machine
 * copy of the deferral list a next round can reach today, and the id shape is
 * how its deferral entries are told apart from everything else it holds.
 */
// 指摘成果物内の保留IDは D<round>-<n>。
// Step 6 の「指摘一つに名前一つ」の規則で保留に独自の連番を与え、R のカウンターが buildLedger の採番と合うようにする。
// 現在、次ラウンドが読める保留一覧の機械可読コピーはこの成果物のみで、IDの形により他の項目と区別する。
export const DEFERRED_ID_SHAPE = /^D\d+-\d+$/;

/** Anchor proximity: how far apart two lines may sit and still be one claim. */
// 同じ指摘と扱える、二つのアンカー行の最大距離。
export const DEDUP_LINE_TOLERANCE = 5;
/** Claim similarity (Jaccard over title tokens) when anchor proximity holds. */
// アンカーが近い場合に求める指摘の類似度。
// タイトルのトークン集合の Jaccard 係数を使う。
export const DEDUP_MIN_SIMILARITY = 0.6;
/** The stricter bar when either side carries no line to compare. */
// 片側に比較できる行番号がない場合の、より厳しい基準。
export const DEDUP_LINELESS_SIMILARITY = 0.75;
/** A one-word overlap is coincidence, not similarity, whatever the ratio. */
// 割合にかかわらず、単語1個だけの重なりは偶然の一致として扱う。
export const DEDUP_MIN_SHARED_TOKENS = 2;

// 【補足】候補として受け付ける重要度（severity）の一覧。validateCandidates() でこれ以外を拒否する。
const CANDIDATE_SEVERITIES = ['Critical', 'Suggestion', 'Nice to have'];

/**
 * One pooled candidate, as the orchestrator writes it after the Step 4
 * finder-union merge. Only the four matching fields are validated; everything
 * else rides through untouched, so the report's `kept` list stays sufficient
 * to build the verify shard files from (failure scenario, source tags, …).
 */
// Step 4 で発見担当の結果を統合した後にオーケストレーターが書く候補1件。
// 照合に使う4項目だけを検証し、失敗シナリオや情報源のタグなどは変更せず引き継ぐ。
// これによりレポートの kept だけで検証担当用の各ファイルを作れる。
export interface DedupCandidate {
  file: string;
  title: string;
  severity: string;
  line?: number;
  // 【補足】インデックスシグネチャ。上の 4 項目以外の任意のキーも許し、値は unknown として保持する。
  // Java の Map<String, Object> を兼ねたクラスのようなもので、追加情報をそのまま kept に引き継ぐために使う。
  [key: string]: unknown;
}

/** One carried-ledger entry a candidate can match. */
// 候補と照合できる、引き継ぎ台帳の一項目。
interface CarriedEntry {
  id: string;
  file: string;
  line?: number;
  critical: boolean;
  /** The texts similarity runs over — a ledger title, or an artifact
   *  entry's summary and shortSummary; the best score counts. */
  // 類似度を測るテキスト。
  // 台帳ではタイトル、成果物では summary と shortSummary を使い、最も高い値を採る。
  texts: string[];
  // 【補足】文字列リテラル型のユニオン。'posted'（投稿済み指摘由来）か 'deferred'（保留由来）のどちらかだけを取る。
  // Java の enum に近いが、実体は単なる文字列なので JSON にそのまま書ける。
  via: 'posted' | 'deferred';
}

// 【補足】検証前に除外した候補 1 件の記録。matchedId は一致した台帳/保留の ID（R… または D…）。
export interface DroppedCandidate {
  file: string;
  line?: number;
  title: string;
  severity: string;
  matchedId: string;
  matchedTitle: string;
  via: 'posted' | 'deferred';
}

// 【補足】このコマンドが書き出すレポート全体の形。`v: 1` はリテラル型で、値 1 だけを許すスキーマ版番号。
export interface LedgerDedupReport {
  v: 1;
  /**
   * Hash of the plan's captured diff — the freshness key `ledgerDedupFacts`
   * verifies, exactly as the script-lint gate binds its report. Absent when
   * the diff could not be read; the disclosure then stays silent rather than
   * quoting a report it cannot place.
   */
  // 計画が取得した差分のハッシュ。
  // script-lint のレポートと同様、ledgerDedupFacts が鮮度を照合するキーとなる。
  // 差分が読めなければ値はなく、どのラウンドか確認できないレポートを引用せず、除外の説明を省く。
  diffHash?: string;
  sources: {
    ledger: { round: number; findings: number } | null;
    artifact: { name: string; deferred: number } | null;
  };
  /** THIS invocation's surviving candidates — what the verify shards are
   *  built from. Not cumulative: earlier invocations' kept entries are
   *  already sharded. */
  // 今回の呼び出しで残った候補で、検証担当の分担の元になる。
  // 以前の呼び出しの候補はすでに分割済みなので合算しない。
  kept: DedupCandidate[];
  /** Cumulative within the round: a repeat invocation (a Step 5 reporting
   *  round's fresh findings) merges onto the same-diff report on disk. */
  // ラウンド内の累積値。
  // 同じラウンドで再度呼んだとき（Step 5 の報告ラウンドで新しい指摘が出た場合など）、ディスクの同一差分のレポートに統合する。
  dropped: DroppedCandidate[];
  droppedCount: number;
  note: string;
}

interface DedupArgs {
  plan: string;
  candidates: string;
}

/**
 * The report filename `compose-review` derives too — pr-numbered when the
 * plan resolved a PR, the stable local name otherwise (mirroring the
 * script-lint convention, and covered by cleanup's `qwen-review-<target>-*`
 * sweep on PR targets the same way).
 */
// compose-review も同じ規則で導くレポート名。
// PRが判明していればその番号を使い、それ以外は一定のローカル名を使う。
// script-lint と同じ慣例なので、PRの場合は cleanup の qwen-review-<target>-* の一括片付け対象にも入る。
export function ledgerDedupReportName(pr: unknown): string {
  return isPositivePrNumber(pr)
    ? `qwen-review-pr-${pr}-ledger-dedup.json`
    : 'qwen-review-ledger-dedup.json';
}

/**
 * The typed candidates channel. Hard-validated like every other typed
 * boundary (`toDeferredEntries`): a shapeless entry is refused with its
 * index, never silently skipped — a skipped entry would dodge the dedup on
 * exactly the rounds it exists for, and the orchestrator can fix the file.
 */
// 型の決まった候補の受け渡し口。
// toDeferredEntries など他の型付き境界と同様に厳密に検証し、不正な形の項目は添字を示して拒否する。
// 黙って飛ばすと、重複除去が必要なラウンドで当該項目だけが検査を免れる。
// オーケストレーターはファイルを修正できる。
export function validateCandidates(raw: unknown): DedupCandidate[] {
  if (!Array.isArray(raw)) {
    throw new Error(
      `dedup-candidates: the candidates file must hold a JSON array of ` +
        `{file, line?, title, severity} entries, got ${JSON.stringify(raw)?.slice(0, 200)}`,
    );
  }
  return raw.map((entry, i) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(
        `dedup-candidates: candidates[${i}] must be an object {file, line?, title, severity}`,
      );
    }
    const c = entry as Record<string, unknown>;
    if (typeof c['file'] !== 'string' || c['file'].trim() === '') {
      throw new Error(
        `dedup-candidates: candidates[${i}] needs a non-empty string file`,
      );
    }
    if (typeof c['title'] !== 'string' || c['title'].trim() === '') {
      throw new Error(
        `dedup-candidates: candidates[${i}] needs a non-empty string title`,
      );
    }
    if (
      typeof c['severity'] !== 'string' ||
      !CANDIDATE_SEVERITIES.includes(c['severity'])
    ) {
      throw new Error(
        `dedup-candidates: candidates[${i}].severity must be one of ` +
          `${CANDIDATE_SEVERITIES.join('|')}, got ${JSON.stringify(c['severity'])}`,
      );
    }
    if (
      c['line'] !== undefined &&
      (typeof c['line'] !== 'number' ||
        !Number.isInteger(c['line']) ||
        c['line'] < 1)
    ) {
      throw new Error(
        `dedup-candidates: candidates[${i}].line must be a positive integer when present`,
      );
    }
    return c as DedupCandidate;
  });
}

/** Path equality across the two model-written sides, nothing cleverer. */
// モデルが書いた両側のパスが等しいかだけを比較する。
function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').trim();
}

/**
 * Title tokens for the similarity test: lowercased identifier-ish runs of
 * three characters or more. Short function words drop out by length alone —
 * no stopword list to maintain — and what remains is the claim's vocabulary.
 */
// タイトルの比較には小文字化した3文字以上の、識別子に似た文字列を使う。
// 短い機能語は長さだけで除けるので、除外単語一覧を保守せずに指摘内容の語彙を抽出できる。
export function titleTokens(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9_$.]{3,}/g) ?? []);
}

// 【補足】Jaccard 係数 = 共通要素数 / 和集合の要素数。例: {a,b,c} と {b,c,d} なら 2/4 = 0.5。
// shared（共通トークン数）も返し、DEDUP_MIN_SHARED_TOKENS による「1 語だけの一致」の除外に使う。
function jaccard(
  a: Set<string>,
  b: Set<string>,
): { sim: number; shared: number } {
  if (a.size === 0 || b.size === 0) return { sim: 0, shared: 0 };
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return { sim: shared / (a.size + b.size - shared), shared };
}

/**
 * Does this candidate restate this carried entry? Same file, anchor
 * proximity when both sides carry one, and claim similarity above the bar —
 * with the severity guard first: a Critical candidate may only drop against
 * a Critical entry, so an escalation of a carried Suggestion still reaches
 * verification (Step 6 re-reports a still-standing entry at its recorded
 * severity; nothing downstream would recover the upgrade).
 */
// 候補が引き継ぎ項目の言い直しかを判定する。
// まず重大度を確認し、Critical の候補は Critical の項目とだけ重複にできる。
// 引き継いだ Suggestion の重大度が上がった場合は検証へ送る。
// Step 6 は未解決の項目を記録済みの重大度で再報告するため、ここで落とすと以後引き上げを拾えない。
// その上で、同じファイル、双方に行番号があれば近いアンカー、基準以上の内容の類似度を求める。
export function candidateMatches(
  candidate: DedupCandidate,
  entry: CarriedEntry,
): boolean {
  if (candidate.severity === 'Critical' && !entry.critical) return false;
  if (normalizePath(candidate.file) !== normalizePath(entry.file)) return false;
  const candTokens = titleTokens(candidate.title);
  let best = { sim: 0, shared: 0 };
  for (const text of entry.texts) {
    const s = jaccard(candTokens, titleTokens(text));
    if (s.sim > best.sim) best = s;
  }
  // 【補足】判定手順: (1) 重要度ガード → (2) 同一ファイル → (3) 共通トークン 2 個以上 →
  // (4) 双方に行番号があれば ±5 行以内かつ類似度 0.6 以上、片方でも無ければ類似度 0.75 以上。
  if (best.shared < DEDUP_MIN_SHARED_TOKENS) return false;
  if (candidate.line !== undefined && entry.line !== undefined) {
    if (Math.abs(candidate.line - entry.line) > DEDUP_LINE_TOLERANCE) {
      return false;
    }
    return best.sim >= DEDUP_MIN_SIMILARITY;
  }
  return best.sim >= DEDUP_LINELESS_SIMILARITY;
}

/**
 * The side file's posted work list, through the ledger's own admission test
 * and caps — the same read `prevLedgerFacts` performs, because the side file
 * is an untrusted shape arriving beside the plan, not a marker `parseLedger`
 * already normalised. Null when absent or shapeless (round 1, a fresh
 * environment, a non-PR plan): the dedup then has no posted list to match,
 * which fails open to keeping every candidate.
 */
// 補助ファイルの投稿済み作業一覧は台帳自身の受入条件と上限を適用して読む。
// 計画の隣から来るファイルは信頼済みではなく、parseLedger が正規化した後のマーカーとも限らないため、prevLedgerFacts と同じ読み方を使う。
// 第1ラウンド、新しい環境、PR以外の計画などで存在しないか形式が不正なら null。
// 照合する一覧がないときはすべての候補を残す。
function postedEntries(
  planDir: string,
  pr: unknown,
): { entries: CarriedEntry[]; round: number } | null {
  let prev: Ledger;
  try {
    prev = JSON.parse(
      readFileSync(
        join(planDir, `qwen-review-pr-${pr}-prev-ledger.json`),
        'utf8',
      ),
    ) as Ledger;
  } catch {
    return null;
  }
  const round =
    Number.isInteger(prev?.round) && prev.round > 0 ? prev.round : 0;
  if (round === 0 || !Array.isArray(prev.findings)) return null;
  // 【補足】`(f): f is LedgerFinding => …` は型ガード付きの述語。filter の結果の型が LedgerFinding[] に絞り込まれる。
  const entries = prev.findings
    .filter((f): f is LedgerFinding => isLedgerFinding(f, round))
    .map(normalizeLedgerFinding)
    // A stand-in path (`(body)`, `(unknown)`) names no file unless the `k`
    // flag says it literally is one — same exclusion the convergence join
    // applies, or a body-only Critical would match any pathless claim.
    // Compared through normalizePath because candidateMatches does: a padded
    // spelling that slips past the raw comparison matches a pathless
    // candidate after trimming and drops it.
    // (body) や (unknown) の仮パスは、k が実際にその名前のファイルだと示さない限りファイルを指さない。
    // 収束の照合と同じく除外し、本文だけの Critical が任意のパスなし候補に一致するのを防ぐ。
    // candidateMatches と同様に normalizePath を使う。
    // 空白付き表記が生の比較だけを抜けると、後で空白を除いた結果パスなし候補と一致してしまう。
    .filter((f) => !isStandInName(normalizePath(f.file)) || f.k === 1)
    .map((f) => ({
      id: f.id,
      file: f.file,
      ...(f.line !== undefined ? { line: f.line } : {}),
      critical: f.sev === 'C',
      texts: [f.title],
      via: 'posted' as const,
    }));
  return { entries, round };
}

/**
 * The previous round's deferral entries, from the newest saved findings
 * artifact for this PR (`.qwen/reviews/<date>-<time>-pr-<n>.json`). Only the
 * `D<round>-<n>` entries participate: a posted finding is matched through
 * the side file above (the authoritative cross-environment work list), and
 * an artifact `R` entry may predate rounds the ledger has since ruled —
 * while a low-confidence terminal-only finding must never absorb a
 * candidate at all, because nothing downstream would rule on it and the
 * claim would simply vanish, and a deferral the fix run closed (`fixed`,
 * or `no_change_needed` — findings.ts takes both off the reader's plate)
 * is no longer standing, so matching it would lose a regression or a
 * revival of the very claim it closed. Local-only by nature, exactly like
 * the incremental cache: a CI or fresh-clone round has no artifact and
 * loses only the deferral half.
 *
 * The return also carries the round that SAVED the artifact, recovered
 * from the ledger marker inside the composed body `save-artifact`
 * persisted — the caller fences on it, because the entry outcomes above
 * are only as fresh as that round (see `runDedupCandidates`).
 */
// このPRで最新の指摘成果物（.qwen/reviews/<date>-<time>-pr-<n>.json）から、以前の保留項目を取る。
// 使うのは D<round>-<n> だけ。
// 投稿済み指摘は環境をまたぐ正本の作業一覧である補助ファイルと照合し、成果物の R 項目はその後に台帳で判定済みかもしれない。
// 低確度で端末表示だけの項目は後段で判定されず、候補を吸収すると単に消えるので使わない。
// fixed または no_change_needed になって findings.ts が対応対象から除いた保留も使わない。
// そうしなければ修正後の再発や撤回した主張の復活を失う。
// 増分キャッシュと同様、これはローカルにあるものだけが対象で、CI や新規クローンでは保留との照合だけを省く。
// save-artifact が保存した投稿本文の台帳マーカーから保存時のラウンドも復元して返す。
// 結果はその時点の鮮度しかないため、呼び出し側がラウンドを照合する（runDedupCandidates 参照）。
function deferredEntries(
  planDir: string,
  pr: unknown,
): { entries: CarriedEntry[]; name: string; round: number | undefined } | null {
  // 【補足】計画は `.qwen/tmp/` にあるため、その兄弟ディレクトリ `.qwen/reviews/` を探す【推測】。
  // ファイル名は日付時刻順に並ぶので、sort() の末尾（at(-1)）が最新の成果物になる。
  const reviewsDir = resolve(planDir, '..', 'reviews');
  const pattern = new RegExp(`^\\d{4}-\\d{2}-\\d{2}-\\d{6}-pr-${pr}\\.json$`);
  let newest: string | undefined;
  try {
    newest = readdirSync(reviewsDir)
      .filter((name) => pattern.test(name))
      .sort()
      .at(-1);
  } catch {
    return null;
  }
  if (!newest) return null;
  let artifact: {
    schemaVersion?: unknown;
    findings?: unknown;
    verdict?: unknown;
  };
  try {
    artifact = JSON.parse(readFileSync(join(reviewsDir, newest), 'utf8'));
  } catch {
    return null;
  }
  if (artifact?.schemaVersion !== 1 || !Array.isArray(artifact.findings)) {
    return null;
  }
  // The saving round rides where the artifact already persists it: the
  // composed body's ledger marker, stamped by the very round that posted
  // and then saved this artifact.
  // 保存時のラウンドは、成果物がすでに持つ投稿本文の台帳マーカーにある。
  // 投稿して成果物を保存した同じラウンドが付けた印である。
  const verdict =
    artifact.verdict !== null && typeof artifact.verdict === 'object'
      ? (artifact.verdict as { body?: unknown })
      : undefined;
  const round = parseLedger(
    typeof verdict?.body === 'string' ? verdict.body : undefined,
  )?.round;
  const entries: CarriedEntry[] = [];
  for (const raw of artifact.findings) {
    const f = raw as {
      id?: unknown;
      severity?: unknown;
      confidence?: unknown;
      outcome?: unknown;
      summary?: unknown;
      shortSummary?: unknown;
      locations?: unknown;
    };
    if (typeof f?.id !== 'string' || !DEFERRED_ID_SHAPE.test(f.id)) continue;
    // The id shape admits; the entry's own state decides. A low-confidence
    // entry is terminal-only and never ruled on, and a closed outcome is no
    // longer standing — either absorbing a candidate would vanish the claim.
    // IDの形式を最初の条件とし、採用は項目自身の状態で決める。
    // 低確度の項目は端末表示だけで判定を受けず、解消済みの項目は継続中でない。
    // どちらが候補を吸収しても指摘を失ってしまう。
    if (f.confidence !== 'high') continue;
    if (f.outcome === 'fixed' || f.outcome === 'no_change_needed') continue;
    const texts = [f.summary, f.shortSummary].filter(
      (t): t is string => typeof t === 'string' && t.trim() !== '',
    );
    if (texts.length === 0) continue;
    const critical = f.severity === 'Critical';
    const locations = Array.isArray(f.locations) ? f.locations : [];
    for (const loc of locations) {
      const l = loc as { file?: unknown; line?: unknown };
      if (typeof l?.file !== 'string' || l.file.trim() === '') continue;
      // The artifact carries no `k` disambiguator, so the posted carrier's
      // stand-in exclusion is unconditional here: path equality over
      // `(body)` is vacuous, and a standing pathless deferral would absorb
      // every genuinely new pathless candidate before verification.
      // Normalized like the posted arm, for the same trimmed-match reason.
      // 成果物には k の区別がないので、投稿済みの記録で使う仮パスの除外を常に適用する。
      // (body) の一致にファイルの意味はなく、保留中のパスなし項目が新しいパスなし候補を検証前にすべて吸収してしまう。
      // 空白除去後に比較するための正規化も投稿済み側とそろえる。
      if (isStandInName(normalizePath(l.file))) continue;
      entries.push({
        id: f.id,
        file: l.file,
        ...(typeof l.line === 'number' && Number.isInteger(l.line)
          ? { line: l.line }
          : {}),
        critical,
        texts,
        via: 'deferred',
      });
    }
  }
  return { entries, name: newest, round };
}

// 【補足】コマンド本体。処理の流れ:
// 1. 計画 JSON と候補 JSON を読み、候補を validateCandidates() で検証する。
// 2. PR 番号があれば、投稿済み一覧（postedEntries）と保留一覧（deferredEntries）を読み込む。
// 3. 保留一覧は補助ファイルと同じラウンドの場合だけ使う（ラウンド境界）。
// 4. 差分ハッシュが取れれば各候補を candidateMatches() で照合し、kept / dropped に振り分ける。
// 5. 同じ差分の既存レポートがあれば dropped を累積・重複除去して書き出し、レポートを返す。
// 照合元が読めない場合はいずれも「除外しない」方向（fail open）に倒している。
export function runDedupCandidates(args: DedupArgs): LedgerDedupReport {
  let plan: { prNumber?: unknown; diffPathAbsolute?: unknown };
  try {
    plan = JSON.parse(readFileSync(args.plan, 'utf8'));
  } catch (err) {
    throw new Error(
      `dedup-candidates: cannot read the plan ${args.plan}: ${(err as Error).message}`,
    );
  }
  let rawCandidates: unknown;
  try {
    rawCandidates = JSON.parse(readFileSync(args.candidates, 'utf8'));
  } catch (err) {
    throw new Error(
      `dedup-candidates: cannot read the candidates ${args.candidates}: ${(err as Error).message}`,
    );
  }
  const candidates = validateCandidates(rawCandidates);

  const planDir = dirname(resolve(args.plan));
  const pr = isPositivePrNumber(plan.prNumber) ? plan.prNumber : undefined;
  const diffHash = diffHashOf(plan.diffPathAbsolute);
  const posted = pr !== undefined ? postedEntries(planDir, pr) : null;
  const deferredLoaded = pr !== undefined ? deferredEntries(planDir, pr) : null;
  // The round fence: the artifact's deferral outcomes are only as fresh as
  // the round that saved it, and rounds alternate machines by design — a
  // deferral another machine's round closed still reads as standing in this
  // machine's older copy, so dropping a re-derived candidate against it
  // would lose the claim on no ledger, off the standing record, and before
  // any verifier saw it: the unrecoverable direction. The half runs only
  // when the artifact IS the side file's round; every other state (an older
  // artifact, an unrecoverable round, no side file to fence against) skips
  // it, the conservative direction the module header declares.
  // ラウンド境界を照合する。
  // 成果物上の保留結果は保存ラウンド時点のもので、別のマシンが次ラウンドを動かすことも想定する。
  // そこで解消された保留がこちらの古いコピーでは継続中に見え、それとの一致で再検出した指摘を除くと、台帳にも継続中の保留にも残らず検証担当も見ないまま消える。
  // 補助ファイルと成果物が同じラウンドのときだけ保留照合を使う。
  // 成果物が古い、ラウンドを復元できない、比較する補助ファイルがないなど、それ以外は飛ばして新しい指摘を残す。
  const deferred =
    deferredLoaded !== null &&
    posted !== null &&
    deferredLoaded.round === posted.round
      ? deferredLoaded
      : null;
  // Posted first: when a claim exists in both carriers, the drop should cite
  // the id the Step 6 ruling will use.
  // 同じ指摘が両方にある場合は Step 6 が使うIDを除外理由として引用するため、投稿済みの項目を先に置く。
  const carried = [...(posted?.entries ?? []), ...(deferred?.entries ?? [])];

  const kept: DedupCandidate[] = [];
  const dropped: DroppedCandidate[] = [];
  if (diffHash === undefined) {
    // The drop is irreversible and the disclosure is keyed to a report
    // hash-bound to THIS round's diff — an unhashable diff would set
    // candidates aside with nothing `ledgerDedupFacts` can ever render.
    // Dedup is an optimization, not a gate: keep everything. The
    // script-lint gate this module imitates fails closed on the same
    // absent hash; here failing open is the conservative direction.
    // 一度除いた候補は戻らず、その説明は今回の差分とハッシュで結び付いたレポートを必要とする。
    // ハッシュを取れないまま除くと ledgerDedupFacts がその結果を一度も表示できない。
    // 重複除去は最適化なので、その場合はすべて残す。
    // 参考にした script-lint の検査は同じ欠落で止めるが、ここでは保持する方が保守的である。
    kept.push(...candidates);
  } else {
    for (const candidate of candidates) {
      const match = carried.find((entry) => candidateMatches(candidate, entry));
      if (!match) {
        kept.push(candidate);
        continue;
      }
      dropped.push({
        file: candidate.file,
        ...(candidate.line !== undefined ? { line: candidate.line } : {}),
        title: candidate.title,
        severity: candidate.severity,
        matchedId: match.id,
        matchedTitle: match.texts[0],
        via: match.via,
      });
    }
  }

  const outPath = join(planDir, ledgerDedupReportName(pr));
  // A repeat invocation within the round (a Step 5 reporting round's fresh
  // findings) accumulates: the disclosure reads ONE report, and overwriting
  // would erase the earlier batches' drops from it. A report bound to a
  // different diff is another round's leftovers and is replaced whole.
  // 同じラウンドでの再実行（Step 5 の報告ラウンドで新しい指摘が挙がる場合など）は累積する。
  // 公開する説明は一つのレポートしか読まないので、全体を上書きすると以前のバッチの除外記録が消える。
  // 別の差分に結び付いたレポートなら前ラウンドの残りなので全置換する。
  let cumulative = dropped;
  try {
    const existing = JSON.parse(
      readFileSync(outPath, 'utf8'),
    ) as LedgerDedupReport;
    if (
      existing?.v === 1 &&
      existing.diffHash !== undefined &&
      existing.diffHash === diffHash &&
      Array.isArray(existing.dropped) &&
      // Admit only the shape the disclosure quotes — a shapeless entry in a
      // same-hash file would otherwise merge a phantom set-aside into it.
      // 公開する説明が実際に引用する形式だけを受け付ける。
      // 同じハッシュのファイルでも、形が不正な項目から架空の除外が混じらないようにする。
      existing.dropped.every(
        (d) =>
          d !== null &&
          typeof d === 'object' &&
          typeof (d as DroppedCandidate).file === 'string' &&
          typeof (d as DroppedCandidate).title === 'string' &&
          typeof (d as DroppedCandidate).matchedId === 'string' &&
          (LEDGER_ID_SHAPE.test((d as DroppedCandidate).matchedId) ||
            DEFERRED_ID_SHAPE.test((d as DroppedCandidate).matchedId)),
      )
    ) {
      cumulative = [
        // Re-validate a leftover against the carriers THIS invocation
        // loaded: a cross-run report can cite an entry a later round
        // closed or lost, and only this round's carriers say what still
        // stands — a stale citation would disclose a set-aside that this
        // round never made. Within-round repeats reload the same
        // carriers, so the filter is lossless there.
        // 残存レポートの項目を、今回読んだ引き継ぎ記録と再照合する。
        // 前の実行の引用先は後のラウンドで閉じたり失われたりし得る。
        // 今回の記録にまだ残るものだけが有効で、古い引用では今回実際にしていない除外を公表してしまう。
        // 同一ラウンドの再試行は同じ記録を読むので、この検査で有効分を失わない。
        ...existing.dropped.filter((d) =>
          carried.some((e) => e.id === d.matchedId),
        ),
        ...dropped,
      ];
    }
  } catch {
    // No usable prior report — this invocation's drops stand alone.
    // 利用可能な先行レポートがないため、今回の除外分だけとする。
  }
  // Identity-dedupe the merge: a within-round retry re-runs the SAME
  // candidates file, and a cross-run leftover merges a same-diff report —
  // either would otherwise count one set-aside candidate twice in the
  // posted disclosure.
  // 統合時に識別情報で重複を除く。
  // 同じラウンドでの再試行は同じ候補ファイルを再処理し、別実行の残りも同じ差分のレポートに統合され得る。
  // そのままでは公開する説明が一つの除外候補を二度数える。
  const dropIdentity = (d: DroppedCandidate): string =>
    [d.file, d.line ?? '', d.title, d.matchedId].join('\u0000');
  const seen = new Set<string>();
  cumulative = cumulative.filter((d) => {
    const key = dropIdentity(d);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  // 【補足】note は人間（とオーケストレーター）向けの 1 行要約。ハンドラーが標準エラー出力に出す。
  const parts = [
    `Carried-ledger dedup: ${candidates.length} candidate(s), ` +
      `${dropped.length} set aside before verification` +
      (cumulative.length !== dropped.length
        ? ` (${cumulative.length} cumulative this round)`
        : '') +
      `.`,
  ];
  parts.push(
    posted
      ? `Posted work list: round ${posted.round}, ${posted.entries.length} entries.`
      : `No posted work list recovered — posted-finding dedup skipped.`,
  );
  parts.push(
    deferred
      ? `Deferral record: ${deferred.name}, ${deferred.entries.length} entries.`
      : deferredLoaded === null
        ? `No findings artifact for this PR on this machine — deferral dedup skipped.`
        : `Findings artifact ${deferredLoaded.name} cannot be fenced to the recovered work list's round — deferral dedup skipped.`,
  );
  if (diffHash === undefined) {
    parts.push(
      `The plan's diff could not be hashed — dedup skipped, every candidate kept.`,
    );
  }
  const report: LedgerDedupReport = {
    v: 1,
    ...(diffHash ? { diffHash } : {}),
    sources: {
      ledger: posted
        ? { round: posted.round, findings: posted.entries.length }
        : null,
      artifact: deferred
        ? { name: deferred.name, deferred: deferred.entries.length }
        : null,
    },
    kept,
    dropped: cumulative,
    droppedCount: cumulative.length,
    note: parts.join(' '),
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  return report;
}

/**
 * The disclosure's read side, for `compose-review`: the set-aside count and
 * the matched ids, from a report verifiably bound to THIS round's diff. Same
 * freshness key as the script-lint gate, opposite failure direction: nothing
 * is owed here, so an absent, stale, or unverifiable report renders nothing
 * rather than capping — the dedup is an optimization, not a gate.
 */
// compose-review が公開用に読む、除外件数と一致したID。
// 今回の差分と照合可能なハッシュを持つレポートから取得する。
// script-lint と同じ鮮度キーを使うが、ここは必須の検査でなく最適化なので、レポートが欠落・古い・確認不能なら制限を課さず何も表示しない。
export function ledgerDedupFacts(planPath: string): {
  droppedCount: number;
  /** Matched ids in first-appearance order, shape-validated, with counts. */
  // 一致したIDを最初に登場した順に、形式を検証し、件数を付けて返す。
  ids: Array<{ id: string; n: number }>;
} {
  // 【補足】compose-review.ts の投稿本文組み立て処理から呼ばれる。どんな失敗でも例外を投げず none を返し、
  // 表示を省くだけにする（重複除去は任意の最適化なので、投稿処理を止めない）。
  const none = { droppedCount: 0, ids: [] };
  try {
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as {
      prNumber?: unknown;
      diffPathAbsolute?: unknown;
    };
    const pr = isPositivePrNumber(plan.prNumber) ? plan.prNumber : undefined;
    const report = JSON.parse(
      readFileSync(
        join(dirname(resolve(planPath)), ledgerDedupReportName(pr)),
        'utf8',
      ),
    ) as LedgerDedupReport;
    if (report?.v !== 1 || !Array.isArray(report.dropped)) return none;
    const planDiffHash = diffHashOf(plan.diffPathAbsolute);
    // Both sides present and equal, or the report cannot be placed — the
    // same `undefined !== undefined` trap the script-lint gate names.
    // 両側に値があって一致しなければ、レポートがどの差分に属するかは判断できない。
    // script-lint の検査でも触れている undefined 同士の比較の落とし穴と同じ。
    if (!planDiffHash || report.diffHash !== planDiffHash) return none;
    const ids: Array<{ id: string; n: number }> = [];
    for (const d of report.dropped) {
      const id = (d as DroppedCandidate)?.matchedId;
      if (
        typeof id !== 'string' ||
        !(LEDGER_ID_SHAPE.test(id) || DEFERRED_ID_SHAPE.test(id))
      ) {
        continue;
      }
      const seen = ids.find((e) => e.id === id);
      if (seen) seen.n += 1;
      else ids.push({ id, n: 1 });
    }
    return { droppedCount: report.dropped.length, ids };
  } catch {
    return none;
  }
}

// 【補足】yargs のコマンド定義。エラー時は終了コード 1 にしてメッセージを標準エラー出力に出す。
export const dedupCandidatesCommand: CommandModule = {
  command: 'dedup-candidates',
  describe:
    'Drop pooled review candidates that restate entries the carried ledger ' +
    'already holds (posted findings and deferrals), before any verifier is ' +
    'spent on them; the report is what the verify shards are built from',
  builder: (yargs) =>
    yargs
      .option('plan', {
        type: 'string',
        demandOption: true,
        describe: 'Path to the plan report from Step 1',
      })
      .option('candidates', {
        type: 'string',
        demandOption: true,
        describe:
          'JSON array of pooled candidates: {file, line?, title, severity}, extra fields ride through',
      }),
  handler: (argv) => {
    const args = argv as unknown as DedupArgs;
    try {
      const report = runDedupCandidates(args);
      // Print the JSON as well as writing it: the orchestrator shards from
      // the `kept` list it reads here (Build & Test and script-lint do the
      // same write-then-print).
      // JSON はファイルへ書くだけでなく出力する。
      // オーケストレーターはここで読んだ kept の一覧を検証担当用に分割する。
      // Build & Test と script-lint も同じく書き込み後に表示する。
      writeStdoutLine(JSON.stringify(report, null, 2));
      writeStderrLine(report.note);
    } catch (err) {
      writeStderrLine((err as Error).message);
      process.exitCode = 1;
    }
  },
};
