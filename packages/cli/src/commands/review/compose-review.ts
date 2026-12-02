/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review compose-review`: deterministic event selection and body
// composition for the /review skill's Step 7 submission.
//
// This logic used to be prose — a C/S table, three event-capping overrides,
// a seven-clause body composition, and presubmit downgrade carve-outs,
// restated across four places in SKILL.md. Keeping the restatements in sync
// by hand produced five shipped bugs (four Critical), all of the same shape:
// one downstream branch not updated when an upstream rule gained a new
// state. This module is the single source of truth; the skill gathers the
// state, calls it, and uses `{event, body}` verbatim. 422 recovery is the
// same call with the updated `--comments` file — the counts are counted
// from it, never updated by hand.
//
// The model stays responsible for judgment (what is a Critical, is it
// real); this owns only the bookkeeping that follows from the counts.
//
// 日本語
// `qwen review compose-review`: /review スキルの Step 7（レビュー投稿）で使う、
// イベント（APPROVE / REQUEST_CHANGES / COMMENT）の決定と本文（body）組み立てを決定的に行うコマンド。
//
// このロジックは以前は散文（プロンプト）だった — C/S（Critical / Suggestion）の表、イベントを
// 上限で抑える 3 つの上書き規則、7 節からなる本文の組み立て、presubmit による格下げの例外規定 —
// それらが SKILL.md の 4 か所で繰り返し書かれていた。その写しを手作業で同期させた結果、同じ形の
// バグが 5 件（うち Critical 4 件）出荷された: 上流の規則に新しい状態が増えたとき、下流の分岐の一つが
// 更新されないという形である。このモジュールが唯一の正（single source of truth）であり、スキルは
// 状態を集めてこれを呼び出し、返る `{event, body}` をそのまま使う。422 エラーからの回復も、
// 更新した `--comments` ファイルで同じ呼び出しをするだけ — 件数はそのファイルから数え直され、
// 手で更新されることはない。
//
// 判断（何が Critical か、それは本物か）は引き続きモデル（LLM）の責任であり、
// このモジュールは件数から導かれる帳簿付け（bookkeeping）だけを担う。
//
// 【補足】このファイルの役割: `qwen review compose-review` サブコマンドの実装（約 1 万行）。
// packages/cli/src/commands/review.ts で composeReviewCommand として登録され、/review スキル
// （SKILL.md）の Step 7 から呼ばれる。インラインコメント案（--comments）・計画ファイル（plan）・
// 台帳（ledger: 過去ラウンドの指摘の記録）などを読み、GitHub に投稿するレビューのイベントと本文を
// 決定的に組み立てて JSON で出力する。投稿自体は submit.ts、事前検査は presubmit.ts、
// 台帳の構造は lib/ledger.ts、収束判定は lib/convergence.ts が担当する。
// 【補足】LLM に任せていた「規則の当てはめ」をコードに移すことで、規則の写し間違いによる
// バグを構造的に防ぐ、という設計意図がこのファイル全体を貫いている。

import type { CommandModule } from 'yargs';
import { certifierMatchesRound, roundModelIdFrom } from './lib/round-model.js';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpFile } from './lib/paths.js';
import { dirname, join } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import { getCliVersion } from '../../utils/version.js';
import {
  ChunkPartitionError,
  coverageFromTranscripts,
  verificationGaps,
  TranscriptsUnavailableError,
} from './lib/coverage.js';
import {
  compressSummary,
  BASELINES,
  DIRECTIONS,
  SEVERITIES,
  SOURCES,
  type Baseline,
  type Direction,
  type Severity,
  type Source,
} from './findings.js';
import { BRIEFS } from './lib/agent-briefs.js';
import {
  budgetStopDisclosure,
  budgetStopEntry,
  budgetStopEntryZh,
  roundCapStopEntry,
  roundCapStopEntryZh,
  roundCapStopDisclosure,
  readBudgetStop,
  minutesPhrase,
  verifyBudgetExhausted,
  wallLeftText,
} from './lib/deadline.js';
import {
  interactionEntryOf,
  isFixAuditRound,
  LARGE_REVERSE_AUDIT_ROUNDS,
} from './lib/budget.js';
import { shellQuotePath } from './lib/shell-quote.js';
import {
  HOSTNAME_RE,
  gh,
  getGhHost,
  isOwnerRepo,
  normalizeGhHostForUrl,
  resolveGhHost,
  setGhHost,
} from './lib/gh.js';
import {
  isPositivePrNumber,
  hasExecutableScript,
  requiredAgents,
  reviewMode,
  type RosterPlan,
} from './lib/roster.js';
import { DOCS_NAV_PROFILE } from './lib/docs-nav-profile.js';
import { repositoryContextOf } from './lib/repository-context.js';
import { layerAuditGate } from './lib/layer-audit-gate.js';
import { diffHashOf, type ScriptLintReport } from './script-lint.js';
import { ledgerDedupFacts } from './dedup-candidates.js';
import type { TestPlanReport } from './test-plan.js';
import {
  LEDGER_BODY_FILE,
  canonicalLedgerId,
  LEDGER_ID_SHAPE,
  LEDGER_MAX_CLOSED,
  LEDGER_MAX_ID,
  LEDGER_MAX_TITLE,
  claimLocator,
  isLedgerClosure,
  isLedgerFinding,
  isStandInName,
  normalizeLedgerFinding,
  LEDGER_MAX_BYTES,
  LEDGER_MAX_ROUND,
  LEDGER_UNKNOWN_FILE,
  readClaim,
  serializeLedger,
  streakOf,
  volumeOf,
  type Ledger,
  type LedgerClosure,
  type LedgerFinding,
} from './lib/ledger.js';
import { mdField, stripCommentGrammar } from './lib/md-field.js';
import { CRITICAL_FLOOR_ROUND, FLAT_STREAK_TO_ENGAGE } from './lib/posture.js';
import {
  convergenceAdvisory,
  convergenceAssessment,
  diagnoseConvergence,
  isFreshDraft,
  recommendationsFor,
  renderConvergenceDiagnosis,
  renderMechanismHealth,
  type ConvergenceAssessment,
  type Recommendation,
  type CriticalFloorKind,
  type DraftedFinding,
  type PrevRound,
} from './lib/convergence.js';
import {
  CRITICAL_PREFIX,
  LEADING_INVISIBLE_RE,
  SUGGESTION_PREFIX,
  carriedClaimLine,
  countInlineFindings,
  markerStrippedBody,
  readClaimHead,
  severityOf,
  stripSeverityPrefix,
  unmarkedComments,
  type DraftedComment,
} from './lib/inline-counts.js';
import {
  MODEL_ID_MAX_CHARS,
  footerVersion,
  isFooterSafeModelId,
  rendersAsNothing,
  reviewFooter,
  stripCommentMarkerLines,
  stripFooterSpans,
  stripForUnattributedPost,
  stripReviewFooter,
  stripReviewFooterLine,
} from './lib/review-footer.js';
import { operatorReviewSettings } from './lib/review-settings.js';
import { recordedSeverityFloor } from './lib/authorization.js';

// 【補足】GitHub のレビューイベント種別。TypeScript の文字列リテラルのユニオン型で、
// Java の enum に近いが実体はただの文字列。
export type ReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/**
 * The floor above which a zero-finding Approve is disclosed as low-signal,
 * in the plan's `srcDiffLines` — diff lines belonging to `source` files, the
 * same field the review topology is chosen from (tests, docs and generated
 * files excluded by construction). A trivial edit stays under it even
 * scattered one changed line per hunk (~8 diff lines each with context and
 * hunk header, plus 4 file-header lines), and the smallest diff the topology
 * gate calls big is 500 — so the floor sits well past the typo-fix class and
 * well before "big".
 *
 * 日本語
 * ゼロ件の Approve を「信号が弱い（low-signal）」と開示するかどうかの下限値。計画（plan）の
 * `srcDiffLines`（`source` ファイルに属する差分行数。レビュー構成（topology）の選択にも使う同じ値で、
 * テスト・ドキュメント・生成ファイルは構造上除外される）で測る。些細な修正なら、変更行が
 * 1 ハンクに 1 行ずつ散らばっていても（各ハンクはコンテキストとヘッダー込みで約 8 行、
 * 加えてファイルヘッダー 4 行）この値を超えない。一方、topology ゲートが「大きい」と見なす
 * 最小の差分は 500 行 — なので下限は誤字修正クラスを十分超え、「大きい」よりは十分手前に置かれている。
 */
export const LOW_SIGNAL_SRC_DIFF_LINES = 100;

/**
 * How much a source diff must have grown since the review first measured it
 * before the approach signal fires. A module constant rather than a setting,
 * matching `LOW_SIGNAL_SRC_DIFF_LINES` beside it: the round threshold is the
 * knob an operator would reach for, and a second one buys nothing but a second
 * thing to get wrong. 3x is below the 4x the measured incident reached and
 * well above the drift a normal review round produces.
 *
 * 日本語
 * レビューが最初に計測したときから、ソース差分がどれだけ膨らんだら「アプローチ見直し」の
 * 信号を出すかの倍率。設定値ではなくモジュール定数にしているのは、隣の
 * `LOW_SIGNAL_SRC_DIFF_LINES` と同じ理由: 運用者が調整したくなるのはラウンド数の閾値の方であり、
 * 2 つ目のつまみは間違える箇所を増やすだけ。3 倍は、実測されたインシデントが達した 4 倍より小さく、
 * 通常のレビューラウンドで生じる差分の揺れよりは十分大きい。
 */
export const APPROACH_GROWTH_FACTOR = 3;

/**
 * Rounds before the approach signal can fire, when no operator setting
 * overrides it. Five is the repo's own number for "this has gone on long
 * enough" — AGENTS.md uses it for the review round budget.
 *
 * 日本語
 * 運用者の設定で上書きされない場合に、アプローチ信号が出るまでのラウンド数。5 はこのリポジトリが
 * 「十分長引いた」と見なす数で、AGENTS.md がレビューラウンドの予算に使っている値と同じ。
 */
export const APPROACH_ROUNDS_DEFAULT = 5;

/**
 * GitHub's hard limit on a review body. A POST over it is rejected whole —
 * the review's blockers included — which is the worst failure this module
 * has: a run that found the bug and could not say it.
 *
 * Every individually-bounded contributor already respects a budget (the
 * ledger marker's 8 KiB, the deferral list's 20 × 240). The rest —
 * the unresolved-blocker list, the disclosure sentences, the body
 * Criticals — is model-written prose with no upstream cap, so the FINAL
 * body needs its own budget: measured once, trimmed in a fixed order, and
 * disclosed. A probe composed 67,039 characters on a real shape.
 *
 * 日本語
 * GitHub がレビュー本文に課す絶対上限。これを超える POST はブロッカー指摘も含めて丸ごと拒否される —
 * これはこのモジュールで起こりうる最悪の失敗、つまり「バグを見つけたのに言えない」実行になる。
 *
 * 個別に上限のある寄与要素はすでに予算を守っている（台帳マーカーの 8 KiB、先送りリストの 20 × 240）。
 * 残り — 未解決ブロッカーの一覧、開示文、本文中の Critical — はモデルが書く散文で上流に上限が無いので、
 * 最終的な本文には独自の予算が要る: 一度だけ計測し、決まった順序で切り詰め、それを開示する。
 * 実際の形状で試したところ 67,039 文字が組み立てられた例がある。
 */
const BODY_MAX_CHARS = 65536;

/**
 * Room held back for the ledger marker (appended after the body composes)
 * plus its separator, and a margin for the trim notice itself. Reserved
 * only when the plan names a PR, because only then can a marker ride.
 *
 * 日本語
 * 台帳マーカー（本文の組み立て後に付け足される）とその区切りのために確保しておく領域と、
 * 切り詰め通知そのもののための余白。マーカーが付けられるのは計画が PR を指す場合だけなので、
 * その場合にだけ確保する。
 */
const MARKER_RESERVE = LEDGER_MAX_BYTES + 2;
const BODY_SAFETY_MARGIN = 512;

/**
 * Everything the decided-stop grant reads off the plan and the cache it
 * names, taken in ONE read each. The grant used to re-read both files per
 * consumer — the fence hashed the cache in one `readFileSync` and the
 * ledger enumeration read it again in another — and nothing bound the bytes
 * the fence certified to the bytes the grant enumerated: a writer
 * alternating the model-writable cache between the stamped state and an
 * emptied one won that race in a measured probe. The snapshot is the one
 * owner of the bytes for the whole grant; the hash and the enumeration are
 * projections of the same buffer.
 *
 * `reason` is the capture's own decided-stop reason — the
 * `nothingToReview.reason` field `capture-local` writes when the round is
 * one of the three decided stops — or null when the plan carries no
 * decision. The FIELD is the capture's own: no full-round plan carries it,
 * so a model-written `stopReRule` on a full round finds nothing here and is
 * refused. (The path arrives through the model-written state — the same
 * seam every other `planPath` reader here trusts.) The REASON certifies
 * what could have moved since the ledger round, and the grant's per-reason
 * ruling constraints read that certification.
 *
 * 日本語
 * 「決定済み停止（decided-stop）」の付与処理が計画ファイルと、それが指すキャッシュから読む値すべてを、
 * それぞれ 1 回の読み込みで取ったもの。以前は利用箇所ごとに両ファイルを読み直していた — フェンスは
 * ある `readFileSync` でキャッシュをハッシュし、台帳の列挙は別の読み込みでもう一度読んでいた — ので、
 * フェンスが認証したバイト列と付与処理が列挙したバイト列を結びつけるものが無かった:
 * モデルが書き込めるキャッシュを「スタンプ済みの状態」と「空にした状態」で交互に書き換える書き手が、
 * 実測のプローブでその競合に勝った。スナップショットは付与処理全体を通じて唯一のバイト列の持ち主であり、
 * ハッシュも列挙も同じバッファからの射影である。
 *
 * `reason` はキャプチャ自身の決定済み停止理由 — ラウンドが 3 種類の決定済み停止のいずれかであるときに
 * `capture-local` が書き込む `nothingToReview.reason` フィールド — で、計画が決定を持たないなら null。
 * このフィールドはキャプチャ専用: 通常の（フル）ラウンドの計画はこれを持たないので、フルラウンドで
 * モデルが書いた `stopReRule` はここで何も見つけられず拒否される。（パス自体はモデルが書いた状態を
 * 経由して届く — ここで `planPath` を読む他のすべての箇所が信頼しているのと同じ継ぎ目である。）
 * 理由（REASON）は台帳ラウンド以降に何が動きえたかを認証し、付与処理の理由ごとの裁定制約が
 * その認証を読む。
 * 【補足】TOCTOU（time-of-check to time-of-use: 検査時と使用時のずれ）を避けるため、
 * ファイルは一度だけ読み、以後はこの構造体だけを使う、という設計。
 */
interface StopSnapshot {
  reason: string | null;
  target: string | null;
  cachePath: string | null;
  /**
   * The scope-emptied split key the capture published — the paths whose
   * recorded change is gone. A `superseded` disposition is deduced ONLY
   * from membership here; absent or empty licences none.
   *
   * 日本語
   * キャプチャが公開した「スコープが空になった」分割キー — 記録された変更が消えたパスの一覧。
   * `superseded`（置き換え済み）という裁定は、ここに含まれていることからだけ導かれる。
   * 無い・空の場合は何も許可しない。
   */
  supersededPaths: readonly string[];
  // 【補足】キャッシュの読み取り結果を判別共用体（discriminated union）で表す。`kind` の値で
  // TypeScript が型を絞り込める。Java の sealed interface + record に近い。
  cache:
    | { kind: 'no-path' }
    | { kind: 'missing' }
    | { kind: 'unreadable' }
    | { kind: 'bytes'; bytes: Buffer };
}

// 【補足】計画ファイル（planPath）を読み、StopSnapshot を作る。計画が読めない・壊れている場合は
// 「決定なし」の空スナップショットを返す（例外は投げない）。キャッシュは 1 回だけ読み、
// ENOENT（存在しない）と、その他の読み取り失敗（unreadable）を区別する。
function readStopSnapshot(planPath: string | undefined): StopSnapshot {
  const empty: StopSnapshot = {
    reason: null,
    target: null,
    cachePath: null,
    supersededPaths: [],
    cache: { kind: 'no-path' },
  };
  if (!planPath) return empty;
  let plan: {
    nothingToReview?: unknown;
    target?: unknown;
    cachePath?: unknown;
    incremental?: { scope?: { supersededPaths?: unknown } };
  };
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8')) as typeof plan;
  } catch {
    return empty;
  }
  if (typeof plan !== 'object' || plan === null) return empty;
  const stop = plan.nothingToReview;
  const reason =
    typeof stop === 'object' &&
    stop !== null &&
    typeof (stop as { reason?: unknown }).reason === 'string' &&
    (stop as { reason: string }).reason !== ''
      ? (stop as { reason: string }).reason
      : null;
  const target =
    typeof plan.target === 'string' && plan.target !== '' ? plan.target : null;
  const cachePath =
    typeof plan.cachePath === 'string' && plan.cachePath !== ''
      ? plan.cachePath
      : null;
  const rawSuperseded = plan.incremental?.scope?.supersededPaths;
  const supersededPaths = Array.isArray(rawSuperseded)
    ? rawSuperseded.filter((p): p is string => typeof p === 'string')
    : [];
  let cache: StopSnapshot['cache'] = { kind: 'no-path' };
  if (cachePath !== null) {
    try {
      cache = { kind: 'bytes', bytes: readFileSync(cachePath) };
    } catch (err) {
      // A cache that does not exist recorded no findings — an EMPTY
      // baseline, not an unreadable one. Every other read failure is
      // unreadable: the grant must refuse, never enumerate a guess.
      //
      // 日本語
      // 存在しないキャッシュは「指摘ゼロ件を記録した」ことを意味する — 読めないのではなく空の基準線である。
      // それ以外の読み取り失敗はすべて unreadable 扱い: 付与処理は拒否しなければならず、推測で列挙してはならない。
      cache =
        (err as NodeJS.ErrnoException).code === 'ENOENT'
          ? { kind: 'missing' }
          : { kind: 'unreadable' };
    }
  }
  return { reason, target, cachePath, supersededPaths, cache };
}

/**
 * The rulings each decided-stop reason licences — the capture's own
 * certification of what could have moved since the ledger round (SKILL Step
 * 1's stop branches prescribe the same split): `unchanged-since-last-round`
 * certifies a byte-identical tree where every open finding stands VERBATIM
 * (dispositions are DEDUCED, not judged); `scope-emptied` certifies each
 * anchored path removed or byte-identical, so a finding stands or its bytes
 * superseded it — nothing was reviewed that could fix; `clean-tree`
 * certifies nothing moved since the findings were recorded, so the re-rule
 * JUDGES them. A reason this table does not name licences nothing — the
 * grant fails closed on it.
 *
 * 日本語
 * 決定済み停止の理由ごとに許可される裁定（ruling） — 台帳ラウンド以降に何が動きえたかについての
 * キャプチャ自身の認証（SKILL の Step 1 の停止分岐も同じ分け方を規定している）:
 * `unchanged-since-last-round` はバイト単位で同一のツリーを認証し、未解決の指摘はすべてそのまま
 * 有効（still-stands）となる（裁定は判断されるのではなく導出される）。`scope-emptied` は、指摘が
 * 付いた各パスが削除済みかバイト同一であることを認証するので、指摘は有効のままか、そのバイト列に
 * 置き換えられた（superseded）かのどちらか — 修正しうるものは何もレビューされていない。
 * `clean-tree` は指摘の記録以降何も動いていないことを認証するので、再裁定はそれらを判断（JUDGE）する。
 * この表に無い理由は何も許可しない — 付与処理はそれに対してフェイルクローズする。
 */
const STOP_REASON_RULINGS: Record<string, readonly string[]> = {
  'unchanged-since-last-round': ['still-stands'],
  'scope-emptied': ['still-stands', 'superseded'],
  'clean-tree': ['still-stands', 'fixed', 'superseded'],
};

/**
 * Why a reason's licence is narrower than the full ruling set — the refusal
 * line's second half. `clean-tree` carries no entry: every ruling is
 * licensed there, so no refusal is ever built for it.
 *
 * 日本語
 * ある理由の許可範囲が全裁定集合より狭い理由 — 拒否メッセージの後半部分。`clean-tree` には
 * エントリが無い: そこではすべての裁定が許可されるので、拒否文が作られることがないため。
 */
const STOP_REASON_REFUSAL: Record<string, string> = {
  'unchanged-since-last-round': 'a byte-identical tree can only still-stand',
  'scope-emptied':
    'an emptied scope still-stands or supersedes — nothing was reviewed that could fix',
};

/**
 * The cache ledger's bytes bound into the stop fence — the SHA-256 of the
 * snapshot's bytes, or null when there is no file to hash. A cache that
 * does not exist holds no findings, so null IS a stampable value: the
 * capture stamps it when nothing was cached, and the grant fails closed on
 * a file that appeared since. Computed from the SNAPSHOT, never a second
 * disk read: the hash the fence certifies and the ledger the grant
 * enumerates must be projections of one buffer (the TOCTOU the snapshot
 * exists to close).
 *
 * 日本語
 * 停止フェンスに結び付けるキャッシュ台帳のバイト列 — スナップショットのバイト列の SHA-256、
 * またはハッシュ対象のファイルが無ければ null。存在しないキャッシュは指摘を持たないので、null も
 * スタンプ可能な値である: 何もキャッシュされていなければキャプチャは null をスタンプし、その後に
 * ファイルが現れたら付与処理はフェイルクローズする。スナップショットから計算し、ディスクを
 * 二度読みしない: フェンスが認証するハッシュと付与処理が列挙する台帳は、一つのバッファの
 * 射影でなければならない（スナップショットが塞ぐために存在する TOCTOU）。
 */
function cacheFindingsHash(cache: StopSnapshot['cache']): string | null {
  if (cache.kind !== 'bytes') return null;
  return createHash('sha256').update(cache.bytes).digest('hex');
}

/**
 * The fence `run.ts` applies to the same decided-stop decision, read
 * against the ONE sidecar the capture could have stamped for THIS plan —
 * never the family: a family scan let a sidecar stamped for another target
 * vouch for this one. The fence binds what it finds three ways — the run
 * id the parent published (when one is), the plan's own stop reason (the
 * licence-bearing field is the capture's, not the plan's; `run.ts`'s
 * `readStopSidecar` reads it from the sidecar too), and the cache ledger's
 * content hash the capture stamped at stop time, so the grant's baseline
 * is the ledger the capture saw. With NO published id (an interactive
 * round no `review run` gate reads) the run-id equality alone is waived —
 * the sidecar itself is still required, and its reason, cache path, and
 * findings hash still bind: `capture-local` stamps all three with or
 * without a parent, so there is always something to match, and skipping
 * the fence outright left every interactive grant gated by nothing but
 * model-supplied inputs. Anything else — no usable target, a missing,
 * unparsable, or foreign-stamped sidecar, a departed reason, cache path,
 * or hash — fails closed. Returns null when the fence passes; the refusal
 * line's second half otherwise.
 *
 * 日本語
 * `run.ts` が同じ決定済み停止の判断に適用するフェンスを、キャプチャがこの計画のためにスタンプしえた
 * 唯一のサイドカーファイルに対して読む — 同系統（family）全体ではない: 系統をスキャンすると、
 * 別のターゲット向けにスタンプされたサイドカーがこのターゲットを保証してしまっていた。
 * フェンスは見つけたものを 3 通りに結び付ける — 親プロセスが公開した実行 ID（公開されている場合）、
 * 計画自身の停止理由（許可の根拠となるフィールドは計画ではなくキャプチャのもの。`run.ts` の
 * `readStopSidecar` もサイドカーから読む）、そしてキャプチャが停止時にスタンプしたキャッシュ台帳の
 * 内容ハッシュ。これにより付与処理の基準線は、キャプチャが見た台帳になる。公開 ID が無い場合
 * （`review run` のゲートが読まない対話的ラウンド）は実行 ID の一致だけが免除される — サイドカー自体は
 * 引き続き必須で、その理由・キャッシュパス・指摘ハッシュは引き続き拘束する: `capture-local` は親の
 * 有無にかかわらず 3 つすべてをスタンプするので照合対象は必ず存在し、フェンスを丸ごと飛ばすと
 * 対話的な付与はすべてモデルが与えた入力だけで通ってしまっていた。それ以外 — 使えるターゲットが無い、
 * サイドカーが無い・解析できない・他者のスタンプ、理由・キャッシュパス・ハッシュのずれ — はすべて
 * フェイルクローズ。フェンスを通れば null を、そうでなければ拒否メッセージの後半を返す。
 * 【補足】QWEN_REVIEW_RUN_ID 環境変数は `qwen review run`（run.ts）が子プロセスに渡す実行 ID。
 */
function stopSidecarFenceRefusal(
  snap: StopSnapshot,
  planStopReason: string,
  env: NodeJS.ProcessEnv | undefined,
): string | null {
  const runIdRaw = (env ?? process.env)['QWEN_REVIEW_RUN_ID'];
  const runId =
    typeof runIdRaw === 'string' && runIdRaw !== '' ? runIdRaw : null;
  if (snap.target === null) {
    return (
      'the plan carries no usable target — the sidecar the capture ' +
      'stamped for this re-rule cannot be located.'
    );
  }
  const noSidecar =
    runId !== null
      ? 'a run id is published but no stop sidecar carries its stamp — a ' +
        'stale or foreign stop plan matches the shape but never the fence.'
      : "no stop sidecar carries the capture's stamp for this plan — a " +
        'stop plan without its capture-written sidecar is a shape, not a ' +
        'decision.';
  let stop: {
    runId?: unknown;
    reason?: unknown;
    cachePath?: unknown;
    findingsHash?: unknown;
    supersededPaths?: unknown;
  };
  try {
    const parsed: unknown = JSON.parse(
      readFileSync(tmpFile(snap.target, 'stop.json'), 'utf8'),
    );
    // `JSON.parse('null')` succeeds — a null or non-object sidecar must be
    // the designed refusal, never a bare TypeError off a property read.
    //
    // 日本語
    // `JSON.parse('null')` は成功する — null やオブジェクトでないサイドカーは、プロパティ読み取りで
    // 生の TypeError を出すのではなく、設計どおりの拒否にしなければならない。
    if (typeof parsed !== 'object' || parsed === null) return noSidecar;
    stop = parsed as typeof stop;
  } catch {
    return noSidecar;
  }
  if (runId !== null && stop.runId !== runId) {
    return noSidecar;
  }
  if (stop.reason !== planStopReason) {
    return (
      `the stamped stop sidecar records reason '${String(stop.reason)}', ` +
      `not the plan's '${planStopReason}' — the licence is the capture's ` +
      'own decision, not a reason chosen for it.'
    );
  }
  if (stop.cachePath !== snap.cachePath) {
    return (
      'the stamped stop sidecar names a different cache than the plan — ' +
      "the grant's baseline must be the ledger the capture saw."
    );
  }
  if (stop.findingsHash !== cacheFindingsHash(snap.cache)) {
    return (
      'the cache findings are not the ones the capture stamped — the ' +
      'ledger moved between capture and compose.'
    );
  }
  // The scope-emptied split binds too: the `superseded` deduction reads
  // membership off the plan's `supersededPaths`, and the plan is
  // model-editable after the capture wrote it — a split edited between
  // capture and compose could blanket-supersede a live blocker past a
  // fence that bound only reason/cache/hash. Only the capture-stamped
  // copy certifies the split; a sidecar without one (older, or
  // hand-written) fails closed for this reason.
  //
  // 日本語
  // スコープが空になった（scope-emptied）分割も拘束する: `superseded` の導出は計画の `supersededPaths`
  // への所属を読むが、計画はキャプチャが書いた後でもモデルが編集できる — キャプチャと compose の間に
  // 編集された分割は、理由・キャッシュ・ハッシュしか拘束しないフェンスを素通りして、生きている
  // ブロッカーを一括で superseded 扱いにできてしまう。分割を認証するのはキャプチャがスタンプした写しだけで、
  // それを持たないサイドカー（古いもの、または手書き）はこの理由でフェイルクローズする。
  if (planStopReason === 'scope-emptied') {
    const stamped = stop.supersededPaths;
    if (
      !Array.isArray(stamped) ||
      JSON.stringify(stamped) !== JSON.stringify(snap.supersededPaths)
    ) {
      return (
        "the plan's supersededPaths depart from the split the capture " +
        'stamped — a superseded deduction reads only the ' +
        'capture-certified split.'
      );
    }
  }
  return null;
}

/**
 * The status vocabulary a ledger row may carry — Step 6's own ruling
 * discipline. Anything else is a DRIFTED row, and a drifted row is an
 * unreadable baseline, never a skipped one: `status: 'oppn'` silently
 * shrank the open set below what the ledger really held.
 *
 * 日本語
 * 台帳の行が持ちうる status の語彙 — Step 6 自身の裁定規律。それ以外は「ずれた（DRIFTED）」行であり、
 * ずれた行は読み飛ばすのではなく「読めない基準線」として扱う: `status: 'oppn'` という誤記が、
 * 台帳が実際に持っていた未解決集合を黙って縮めてしまった事例がある。
 */
const LEDGER_STATUS_VOCABULARY = new Set(['open', 'fixed', 'superseded']);

/**
 * The OPEN Critical entries in the cache ledger the snapshot read — the
 * exact set a decided-stop re-rule owes a ruling for, each with the title
 * the ledger recorded under its id when it carries one (the
 * body↔disposition cross-check binds a re-assertion's content against it)
 * and the file it cited (the scope-emptied `superseded` deduction reads
 * membership in `supersededPaths` off it). Null when the plan names no
 * cache or the ledger cannot be read: the completeness check then refuses,
 * because a re-rule whose baseline cannot be read cannot be shown
 * complete. One exception: a cache file that does not exist recorded no
 * findings, so the baseline is EMPTY, not unreadable — that is the
 * nothing-open stop's no-event compose. The cache is model-written (Step
 * 8's prose rules), so every entry is re-validated, and a shape violation
 * — a drifted `status` string included — is an unreadable baseline, never
 * a skipped row: skipping shrinks the open set below what the ledger
 * really holds, and the grant would issue over Criticals it could not
 * enumerate. Enumerated from the SNAPSHOT's bytes — the same buffer the
 * fence hashed — so no second read can race the certification.
 *
 * 日本語
 * スナップショットが読んだキャッシュ台帳中の、未解決（OPEN）の Critical エントリ — 決定済み停止の
 * 再裁定が裁定を出すべき正確な集合。各エントリには、台帳がその id で記録したタイトル（あれば。
 * 本文↔裁定の突き合わせで再主張の内容をこれと照合する）と、引用されたファイル（scope-emptied の
 * `superseded` 導出が `supersededPaths` への所属をこれで読む）が付く。計画がキャッシュを指さない、または
 * 台帳が読めない場合は null: その場合、完全性チェックは拒否する。基準線を読めない再裁定は完全だと
 * 示せないからである。例外が一つ: 存在しないキャッシュファイルは指摘ゼロ件を記録したことになるので、
 * 基準線は読めないのではなく空 — それは「未解決なし」停止でイベントを出さない compose である。
 * キャッシュはモデルが書く（Step 8 の散文規則）ので全エントリを再検証し、形の違反 — ずれた `status`
 * 文字列を含む — は読み飛ばしではなく読めない基準線とする: 読み飛ばすと未解決集合が台帳の実態より
 * 縮み、付与処理が列挙できなかった Critical の上で許可を出してしまう。スナップショットのバイト列
 * （フェンスがハッシュしたのと同じバッファ）から列挙するので、二度目の読み込みが認証と競合することはない。
 * 【補足】戻り値: null = 基準線が読めない（呼び出し側は拒否）、[] = 空、配列 = 未解決 Critical の一覧。
 */
function openLedgerCriticalEntries(
  snap: StopSnapshot,
): Array<{ id: string; title?: string; file?: string }> | null {
  if (snap.cache.kind === 'no-path' || snap.cache.kind === 'unreadable') {
    return null;
  }
  if (snap.cache.kind === 'missing') return [];
  try {
    const cache = JSON.parse(snap.cache.bytes.toString('utf8')) as unknown;
    if (typeof cache !== 'object' || cache === null || Array.isArray(cache)) {
      return null;
    }
    // Older caches carry no findings — nothing to track.
    // 古いキャッシュは findings を持たない — 追跡するものは無い。
    if (!('findings' in cache)) return [];
    // Present but not an array — the baseline is unreadable, not empty.
    // 存在するが配列ではない — 基準線は空ではなく読めない扱い。
    if (!Array.isArray(cache.findings)) return null;
    const entries: Array<{ id: string; title?: string; file?: string }> = [];
    // A repeated id is the same unreadable-baseline refusal as any other
    // shape violation: two rows under one id collapse the grant's
    // set-based completeness check and the last-wins title/file maps into
    // ONE disposition — the "shrank the open set below what the ledger
    // really holds" shape, from the ledger side (the disposition-side
    // duplicate was already refused).
    //
    // 日本語
    // id の重複も、他の形の違反と同じく「読めない基準線」として拒否する: 一つの id に 2 行あると、
    // 付与処理の集合ベースの完全性チェックと、後勝ちのタイトル/ファイル対応表が一つの裁定に潰れてしまう —
    // 台帳側から見た「未解決集合を台帳の実態より縮める」形（裁定側の重複はすでに拒否済み）。
    const seenIds = new Set<string>();
    for (const f of cache.findings) {
      const e = f as {
        id?: unknown;
        severity?: unknown;
        status?: unknown;
        title?: unknown;
        file?: unknown;
      };
      if (
        typeof e !== 'object' ||
        e === null ||
        typeof e.id !== 'string' ||
        e.id === '' ||
        (e.severity !== 'Critical' && e.severity !== 'Suggestion') ||
        typeof e.status !== 'string' ||
        !LEDGER_STATUS_VOCABULARY.has(e.status)
      ) {
        return null;
      }
      // Deduplicated on the CANONICAL spelling: two rows that differ only
      // in leading zeros are one id, and a grant keyed on one of them
      // would silently cover the other (#9940 review, round 28).
      //
      // 日本語
      // 正規化（CANONICAL）された綴りで重複排除する: 先頭のゼロだけが違う 2 行は同じ id であり、
      // 片方に紐付いた付与がもう片方を黙ってカバーしてしまう（#9940 のレビュー、ラウンド 28）。
      const id = canonicalLedgerId(e.id);
      if (seenIds.has(id)) return null;
      seenIds.add(id);
      if (e.severity === 'Critical' && e.status === 'open') {
        // 【補足】`...(条件 ? { title } : {})` は、条件を満たすときだけプロパティを足す TypeScript/JS の
        // スプレッド構文の定番イディオム（undefined のプロパティを作らないため）。
        entries.push({
          id,
          ...(typeof e.title === 'string' && e.title.trim() !== ''
            ? { title: e.title.trim() }
            : {}),
          ...(typeof e.file === 'string' && e.file !== ''
            ? { file: e.file }
            : {}),
        });
      }
    }
    return entries;
  } catch {
    return null;
  }
}

/**
 * Does this plan name a pull request? The budget and the marker must not
 * disagree about whether a marker will ride, so both ask here.
 *
 * 日本語
 * この計画は PR を指しているか？ 予算計算とマーカーが「マーカーが付くかどうか」で食い違っては
 * ならないので、両方ともここに問い合わせる。
 */
function planNamesPr(planPath: string | undefined): boolean {
  try {
    if (!planPath) return false;
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as {
      prNumber?: unknown;
    };
    // The module's ONE predicate for this, shared with every other consumer
    // (`planPrIdentity`, the report names, the round count): a second copy
    // drifts, and a hand-rolled one already did — it accepted the string
    // `'0'` this one rejects, so the budget reserved marker room on a plan
    // the anchor consumers read as PR-less.
    //
    // 日本語
    // このモジュールでこの判定を行う唯一の述語で、他のすべての利用箇所（`planPrIdentity`、レポート名、
    // ラウンド数）と共有している: 2 つ目の写しはずれていくし、手書き版は実際にずれた — それはこちらが
    // 拒否する文字列 `'0'` を受け入れたため、アンカーの利用側が「PR なし」と読む計画に対して、予算は
    // マーカー分の領域を確保してしまった。
    return isPositivePrNumber(plan?.prNumber);
  } catch {
    return false;
  }
}

/**
 * Does this plan carry the focused navigation profile? Read for the
 * mechanism-health note alone: that profile withholds the ledger anchor BY
 * DESIGN on every round (its disclosed coverage gap caps the verdict), so
 * an unanchored recovered round is the profile working, not a stopped
 * chain — the note must not report it as a malfunction on every round of a
 * navigation-only PR.
 *
 * 日本語
 * この計画は「フォーカス型ナビゲーション」プロファイルを持つか？ 仕組みの健全性（mechanism-health）
 * 注記のためだけに読む: そのプロファイルは設計上（BY DESIGN）毎ラウンド台帳アンカーを出さない
 * （開示されたカバレッジの欠落が判定を上限で抑える）ので、アンカーの無い回復ラウンドはプロファイルが
 * 正しく動いている状態であってチェーンが止まったわけではない — ナビゲーションのみの PR の毎ラウンドで
 * それを故障として報告してはならない。
 */
function planIsFocusedNavigation(planPath: string | undefined): boolean {
  try {
    if (!planPath) return false;
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as {
      reviewProfile?: unknown;
    };
    return plan?.reviewProfile === DOCS_NAV_PROFILE;
  } catch {
    return false;
  }
}

/**
 * The deferred-suggestions list's rendered bounds, shared by the
 * duplicate-drop account; the cannot-tell account shares the char cap.
 * Module-scoped because two surfaces read the line cap: the body renderer
 * that applies it, and `verdictLine`, whose "(listed in the body)" claim
 * must turn cap-aware the moment the list overflows — a verdict that counts
 * 21 over a body that lists 20 is a false record persisted into the
 * archived report.
 *
 * 日本語
 * 先送りした提案（deferred suggestions）一覧の描画上限。重複を落とした件数の説明と共有し、
 * 「判断できない」の説明は文字数上限を共有する。モジュールスコープにしているのは行数上限を読む面が
 * 2 つあるため: それを適用する本文描画と、`verdictLine` — 後者の「（本文に記載）」という主張は、一覧が
 * あふれた瞬間に上限を意識したものにならなければならない。21 件と数える判定文が 20 件しか載せていない
 * 本文の上にあると、それはアーカイブされたレポートに残る誤った記録になる。
 */
const MAX_DEFERRED_SUGGESTION_LINES = 20;
const MAX_DEFERRED_SUGGESTION_CHARS = 240;

/**
 * The deterministic source tags, exactly as the body-Critical scan reads
 * them (~`nonDeterministicBodyCriticals`): a `[build]`/`[test]`/`[probe]`
 * finding is pre-confirmed and skips Step 4 by design, so it never produces
 * a verifier delivery — demanding one for it is an unsatisfiable cap.
 *
 * 日本語
 * 決定的（deterministic）なソースタグ。本文中 Critical の走査が読むのとまったく同じ形
 * （~`nonDeterministicBodyCriticals`）: `[build]`/`[test]`/`[probe]` の指摘は事前確認済みで
 * 設計上 Step 4（検証）を飛ばすので、検証者の成果物を生まない — それを要求するのは満たせない上限になる。
 */
const DETERMINISTIC_TAG_RE = /\[(?:build|test|probe)\]/i;

/**
 * The axes a claim line carries (#10291) — `[certifies-falsely]` /
 * `[fails-closed]` for the direction, `[regression]` / `[new-surface]` for
 * the baseline — read from the claim line's HEAD SLOT only (`readClaimHead`):
 * never the title's prose, where a review of this very pipeline quotes the
 * tags without meaning them, and never the body's writable tail, where a
 * forged pair in a footer would defer every drafted Critical at once. The
 * posted comment carries them visibly, the way it carries `[probe]`: the
 * classification is the review's own claim about the finding, and the
 * autofix grep reads the same line.
 *
 * An axis carrying BOTH of its tags is a contradiction and reads as
 * unclassified — which every consumer treats as "posts" — rather than as
 * either value: the tags decide whether a blocker leaves the posting set,
 * and a guess there is the direction that loses work.
 *
 * 日本語
 * クレーム行が持つ軸（#10291） — 方向（direction）として `[certifies-falsely]` / `[fails-closed]`、
 * 基準（baseline）として `[regression]` / `[new-surface]` — をクレーム行の先頭スロット（HEAD SLOT）
 * からだけ読む（`readClaimHead`）: タイトルの散文からは読まない（このパイプライン自体のレビューが
 * 意味なくタグを引用することがある）し、本文の書き込み可能な末尾からも読まない（フッターに偽造された
 * タグの組があると、起草された Critical すべてが一度に先送りされてしまう）。投稿されるコメントは
 * `[probe]` と同様にこれらを見える形で持つ: 分類は指摘についてのレビュー自身の主張であり、
 * autofix の grep も同じ行を読む。
 *
 * 一つの軸が両方のタグを持つのは矛盾であり、どちらかの値ではなく「未分類」として読む — すべての
 * 利用側はそれを「投稿する」として扱う: タグはブロッカーを投稿集合から外すかどうかを決めるので、
 * そこで推測するのは作業を失う方向である。
 * 【補足】`one` は「リスト中でちょうど 1 つだけ一致したらそれを返す」小さなジェネリック関数。
 * `<T extends string>` は Java の `<T extends String>` に相当する型パラメータ。
 */
function axesOfClaim(claim: string | null): {
  direction?: Direction;
  baseline?: Baseline;
} {
  if (claim === null) return {};
  const seen = new Set(readClaimHead(claim).axes);
  const one = <T extends string>(list: readonly T[]): T | undefined => {
    const hits = list.filter((v) => seen.has(v));
    return hits.length === 1 ? hits[0] : undefined;
  };
  const direction = one(DIRECTIONS);
  const baseline = one(BASELINES);
  return {
    ...(direction === undefined ? {} : { direction }),
    ...(baseline === undefined ? {} : { baseline }),
  };
}

/**
 * The ONE statement of which Critical the critical floor defers (#10291):
 * `fails-closed` on `new-surface` — the change narrows what works in a
 * surface the merge base never had, so merging it certifies nothing false
 * and regresses nothing. Every other combination posts: a wrong result
 * presented as correct (`certifies-falsely`) breaks the core promise
 * whatever its baseline, a `regression` makes the merge worse than the base
 * whatever its direction, and a Critical missing either axis is one the
 * floor cannot classify — a blocker in doubt posts.
 *
 * 日本語
 * クリティカル下限（critical floor）がどの Critical を先送りするかを述べる唯一の箇所（#10291）:
 * `new-surface` 上の `fails-closed` — 変更がマージベースに存在しなかった面で動くものを狭めるだけ
 * なので、マージしても誤ったことを認証せず、何も退行させない。それ以外の組み合わせはすべて投稿する:
 * 誤った結果を正しいものとして示す（`certifies-falsely`）のは基準が何であれ中核の約束を破り、
 * `regression` は方向が何であれマージ後をベースより悪くし、どちらかの軸が欠けた Critical は下限が
 * 分類できないもの — 疑わしいブロッカーは投稿する。
 */
function floorDefersCritical(axes: {
  direction?: Direction;
  baseline?: Baseline;
}): boolean {
  return axes.direction === 'fails-closed' && axes.baseline === 'new-surface';
}

/** The marker's one-letter spellings of the axes a claim carries. （クレームが持つ軸を、マーカー用の 1 文字表記に変換する） */
function ledgerAxes(axes: { direction?: Direction; baseline?: Baseline }): {
  d?: 'c' | 'f';
  b?: 'r' | 'n';
} {
  return {
    ...(axes.direction === undefined
      ? {}
      : {
          d:
            axes.direction === 'certifies-falsely'
              ? ('c' as const)
              : ('f' as const),
        }),
    ...(axes.baseline === undefined
      ? {}
      : {
          b: axes.baseline === 'regression' ? ('r' as const) : ('n' as const),
        }),
  };
}

/**
 * A deferred finding, TYPED. The convergence posture removes findings from
 * posting through exactly one channel, and for four review rounds that
 * channel was free text re-parsed for provenance it did not carry: a
 * separator regex classified deterministic source, a marker regex caught
 * mis-routed Criticals, and every round's probe found the spelling each
 * regex excluded — kebab paths, the SKILL's own aggregate suffix, an en
 * dash, `(Critical)`, a title-borne `[test]`. The class closes only by
 * carrying the fields: the model already holds `file`/`line`/`source`/
 * `severity`/`title` for every finding in the artifact it wrote in Step 6,
 * so the entry carries them, `deterministic` derives from `source`, the
 * relocation from `severity`, and the rendered `file:line — [source] title`
 * is formatting — nothing downstream ever parses it back.
 *
 * Validated at the boundary like every other model-written state field:
 * a present entry of the wrong shape is refused (a NaN count is refused
 * the same way), because a channel that un-posts findings must not be
 * guessed at.
 *
 * 日本語
 * 型付けされた（TYPED）先送り指摘。収束姿勢（convergence posture）は指摘を投稿から外す経路を
 * ちょうど一つしか持たないが、4 ラウンドにわたりその経路は、持ってもいない出所情報を再解析される
 * 自由テキストだった: 区切りの正規表現が決定的ソースを分類し、マーカーの正規表現が誤って回された
 * Critical を拾い、毎ラウンドのプローブが各正規表現の取りこぼす綴りを見つけた — ケバブケースのパス、
 * SKILL 自身の集約サフィックス、en ダッシュ、`(Critical)`、タイトル中の `[test]`。この類の問題は
 * フィールドを持たせることでしか閉じられない: モデルは Step 6 で書いた成果物の中で、すべての指摘に
 * ついて `file`/`line`/`source`/`severity`/`title` をすでに持っているので、エントリにそれを持たせる。
 * `deterministic` は `source` から、移し替え（relocation）は `severity` から導出し、描画される
 * `file:line — [source] title` は単なる整形 — 下流でそれを解析し直すことは決してない。
 *
 * モデルが書く他のすべての状態フィールドと同様に境界で検証する: 形の違うエントリが存在すれば拒否する
 * （NaN の件数も同様に拒否）。指摘の投稿を取り消す経路について推測してはならないからである。
 */
export interface DeferredEntry {
  file: string;
  line?: number;
  /** The finding's source tag — decides deterministic (`build`/`test`/`probe`). （指摘のソースタグ。決定的か（`build`/`test`/`probe`）を決める） */
  source: Source;
  /**
   * The finding's severity. A `Suggestion` defers; a `Critical` defers only
   * by its axes at a resolved critical floor — `fails-closed` on
   * `new-surface` (#10291) — and is otherwise RELOCATED into the body
   * Criticals; a `Nice to have` is refused (terminal-only, never publishable).
   *
   * 日本語
   * 指摘の重大度。`Suggestion` は先送りされる。`Critical` は、クリティカル下限が確定しているときに
   * 軸が `new-surface` 上の `fails-closed`（#10291）である場合に限って先送りされ、それ以外は本文の
   * Critical に移し替え（RELOCATED）られる。`Nice to have` は拒否（端末表示専用で、公開されない）。
   */
  severity: Severity;
  /**
   * A Critical's decision axes, copied from the findings artifact. Both must
   * be present for the entry to defer; a Critical carrying neither, or one,
   * is relocated — the floor never guesses a blocker out of the posting set.
   *
   * 日本語
   * Critical の判断軸。findings 成果物からコピーする。先送りするには両方が必要で、どちらも無い・
   * 片方だけの Critical は移し替えられる — 下限がブロッカーを推測で投稿集合から外すことはない。
   */
  direction?: Direction;
  baseline?: Baseline;
  /** One-line claim, rendered inside a code span; a location count may be appended. （1 行のクレーム。コードスパン内に描画され、場所の件数が付くことがある） */
  title: string;
  /** For a pattern aggregate: how many further locations the finding covers. （パターン集約の場合: この指摘がさらに何か所をカバーするか） */
  locations?: number;
}

const DETERMINISTIC_SOURCES: ReadonlySet<Source> = new Set([
  'build',
  'test',
  'probe',
]);

/** Render one entry as the human line — formatting only, never re-parsed. （エントリを人間向けの 1 行に描画する — 整形のみで、再解析はしない） */
export function renderDeferredEntry(entry: DeferredEntry): string {
  const loc =
    entry.line !== undefined ? `${entry.file}:${entry.line}` : entry.file;
  const agg =
    entry.locations && entry.locations > 0
      ? ` (+${entry.locations} locations)`
      : '';
  // A classified Critical in the list is the one line there whose severity
  // the reader cannot assume, so it says so and carries every axis it
  // settled — as the same bracket tags the posted claim line uses. Each
  // axis present, not both-or-nothing: a half-classified Critical the
  // verifier could settle on one side only keeps that side on its record.
  //
  // 日本語
  // 一覧中の分類済み Critical は、読み手が重大度を推測できない唯一の行なので、その旨を明示し、
  // 確定した軸をすべて — 投稿されるクレーム行と同じ角括弧タグとして — 持たせる。全部か無しかではなく
  // 存在する軸ごと: 検証者が片側しか確定できなかった半分類の Critical は、その側を記録に残す。
  const axes = [entry.direction, entry.baseline]
    .filter((a) => a !== undefined)
    .map((a) => ` [${a}]`)
    .join('');
  const classified =
    entry.severity === 'Critical' && axes !== '' ? ` Critical${axes}` : '';
  return `${loc}${agg} — [${entry.source}]${classified} ${entry.title}`;
}

/**
 * One model-written entry flattened to a single line — every CommonMark
 * line ending (`\n`, `\r\n`, or a bare `\r`) becomes a space. Split/join,
 * not a whitespace-normalising regex replace: that backtracks quadratically
 * on a long whitespace run with no line ending in it, and these entries are
 * model-written with no length cap — one such entry stalled a measured
 * probe for seconds at 80k characters.
 *
 * 日本語
 * モデルが書いた 1 エントリを 1 行に潰す — CommonMark のあらゆる改行（`\n`、`\r\n`、単独の `\r`）を
 * 空白にする。空白を正規化する正規表現置換ではなく split/join を使うのは、前者が改行を含まない長い
 * 空白の連続に対して二次的（quadratic）にバックトラックするため。これらのエントリはモデルが書き、
 * 長さ上限が無い — 実測のプローブでは 8 万文字のエントリ 1 件で数秒止まった。
 */
function collapseToLine(text: string): string {
  return text
    .split(/\r\n?|\n/)
    .map((seg) => seg.trim())
    .filter((seg) => seg !== '')
    .join(' ');
}

/**
 * The per-entry bound the deferred, relocated, duplicate-dropped, AND
 * cannot-tell exits apply: collapse line endings, strip a trailing footer
 * the collapse exposed, cap at MAX_DEFERRED_SUGGESTION_CHARS without
 * splitting a surrogate pair, mark a trim with an ellipsis. The relocation
 * exit once bypassed all of it (round-9 finding): twenty-five relocated
 * 4,000-char titles spliced ~100 KB of unbounded model text into the body
 * — the whole review lost at GitHub's 65,536 limit, precisely what the cap
 * on the deferred exit was added to prevent. The free-form bodyCriticals
 * exit is the exception: its entries are the review's only copy of their
 * Criticals, quoted as-is and left unbounded.
 *
 * The footer strip is the folded line's OWN guarantee, applied here so no
 * exit can reach the fold without it: the multi-line strip keeps a footer
 * that sits in quoted code, and the collapse flattens that code shape into
 * a posted line — the duplicates entries reach this fold through
 * `quotedProse` alone, with no ingest-time line strip ahead of them. It
 * runs BEFORE the cap, whose ellipsis would break the `$`-anchored match
 * when the cut lands inside the footer.
 *
 * 日本語
 * 先送り・移し替え・重複除外・「判断できない」の各出口が適用するエントリ単位の上限処理:
 * 改行を潰し、潰したことで露出した末尾のフッターを除去し、サロゲートペアを分断せずに
 * MAX_DEFERRED_SUGGESTION_CHARS で切り、切った場合は省略記号を付ける。移し替えの出口はかつて
 * これを全部すり抜けていた（ラウンド 9 の指摘）: 4,000 文字のタイトル 25 件が、上限の無いモデル
 * テキスト約 100 KB を本文に差し込み — GitHub の 65,536 文字制限でレビュー全体が失われた。
 * これは先送り出口の上限が防ぐために追加されたまさにその事態である。自由形式の bodyCriticals
 * 出口だけは例外: そのエントリはレビューにおける Critical の唯一の写しなので、そのまま引用し上限を課さない。
 *
 * フッター除去は 1 行に畳んだ行自体の保証であり、どの出口もそれ抜きで畳み処理に届かないよう
 * ここで適用する: 複数行のフッター除去は引用コード内にあるフッターを残すが、潰す処理がその
 * コードの形を投稿される 1 行に平らにしてしまう — 重複エントリは `quotedProse` だけを通ってこの
 * 畳み処理に届き、取り込み時の行単位の除去を前に経ていない。上限で切る前に実行するのは、
 * 切れ目がフッターの中に来た場合、省略記号が `$` アンカーの一致を壊すからである。
 *
 */
function boundDeferredLine(rendered: string): string {
  const collapsed = stripReviewFooterLine(collapseToLine(rendered));
  let oneLine = collapsed.slice(0, MAX_DEFERRED_SUGGESTION_CHARS);
  // The cap slices UTF-16 code units; a cut landing inside a surrogate pair
  // leaves a lone high surrogate that serializes as U+FFFD into the posted
  // body — and the zh clause keeps titles untranslated, so astral CJK/emoji
  // at the boundary are a real input, not a curiosity.
  //
  // 日本語
  // 上限は UTF-16 のコード単位で切る。サロゲートペアの途中で切ると孤立した上位サロゲートが残り、
  // 投稿本文に U+FFFD としてシリアライズされる — しかも zh（中国語）節はタイトルを翻訳しないので、
  // 境界にある astral 面の CJK 文字や絵文字は珍しいものではなく現実の入力である。
  if (/[\uD800-\uDBFF]/.test(oneLine.charAt(oneLine.length - 1))) {
    oneLine = oneLine.slice(0, -1);
  }
  // A trimmed entry must say so — a claim cut mid-sentence otherwise renders
  // as a complete finding line on the PR record. A cut inside a trailing
  // `comment <id>` ref drops the fragment first: the kept digit prefix
  // still satisfies the linkifier's digit floor and would anchor a comment
  // that does not exist.
  //
  // 日本語
  // 切り詰めたエントリはそれを明示しなければならない — さもないと文の途中で切れたクレームが、
  // PR の記録上は完全な指摘行として描画される。末尾の `comment <id>` 参照の途中で切れた場合は
  // その断片を先に落とす: 残った数字の接頭辞でもリンク化処理の桁数下限を満たしてしまい、
  // 存在しないコメントにアンカーしてしまうからである。
  if (oneLine.length < collapsed.length) {
    oneLine =
      oneLine.replace(/\s*\(?(?:issue-level )?comment(?: \d*)?$/i, '') + '…';
  }
  return oneLine;
}

// 【補足】モデルが書いた状態 JSON の `deferredSuggestions` 配列を検証し、DeferredEntry[] に変換する。
// 形が不正なら TypeError を投げる（推測で補わない＝フェイルクローズ）。値の型が unknown なのは
// 外部入力だからで、typeof / Array.isArray による型ガードで一つずつ絞り込んでいる。
export function toDeferredEntries(value: unknown): DeferredEntry[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new TypeError(
      `compose-review: deferredSuggestions must be an array of {file, line?, source, severity, direction?, baseline?, title, locations?} entries, got ${JSON.stringify(value)}`,
    );
  }
  return value.map((raw, i) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}] must be an object {file, line?, source, severity, direction?, baseline?, title, locations?} — a free-text entry is not accepted, the channel is typed`,
      );
    }
    const o = raw as Record<string, unknown>;
    const file = typeof o['file'] === 'string' ? o['file'].trim() : '';
    // Strip again AFTER the fold: the one-line render flattens a footer
    // the strip kept as quoted code (an unclosed fence, an indented block)
    // into a single line, destroying the shape that justified keeping it
    // — a trailing footer is still trailing once collapsed, so the folded
    // line is the shape to strip.
    //
    // 日本語
    // 畳んだ後にもう一度除去する: 1 行描画は、除去処理が引用コード（閉じていないフェンス、
    // インデントされたブロック）として残したフッターを 1 行に平らにし、残すことを正当化していた形を
    // 壊してしまう — 末尾のフッターは潰した後も末尾にあるので、畳んだ行こそ除去すべき形である。
    const title =
      typeof o['title'] === 'string'
        ? stripReviewFooterLine(
            collapseToLine(stripReviewFooter(o['title'])),
          ).trim()
        : '';
    const source = o['source'];
    const severity = o['severity'];
    const line = o['line'];
    const locations = o['locations'];
    const direction = o['direction'];
    const baseline = o['baseline'];
    if (file === '' || title === '') {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}] needs a non-empty file and title`,
      );
    }
    if (typeof source !== 'string' || !SOURCES.includes(source as Source)) {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}].source must be one of ${SOURCES.join('|')}, got ${JSON.stringify(source)}`,
      );
    }
    if (
      typeof severity !== 'string' ||
      !SEVERITIES.includes(severity as Severity)
    ) {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}].severity must be one of ${SEVERITIES.join('|')}, got ${JSON.stringify(severity)}`,
      );
    }
    if (severity === 'Nice to have') {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}] is a Nice to have — terminal-only findings are never deferred to the PR; drop it from the state`,
      );
    }
    if (
      line !== undefined &&
      line !== null &&
      (typeof line !== 'number' || !Number.isInteger(line) || line < 1)
    ) {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}].line must be a positive integer when present`,
      );
    }
    if (
      locations !== undefined &&
      locations !== null &&
      (typeof locations !== 'number' ||
        !Number.isInteger(locations) ||
        locations < 0)
    ) {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}].locations must be a non-negative integer when present`,
      );
    }
    // The axes are enums like `severity`, refused when present and outside
    // the list: they decide whether a BLOCKER leaves the posting set, and a
    // misspelling that silently read as "unclassified" would post the
    // finding — the fail-open direction — without anyone seeing why.
    //
    // 日本語
    // 軸は `severity` と同様の列挙値で、存在するのにリスト外なら拒否する: 軸はブロッカーを投稿集合から
    // 外すかどうかを決めるので、綴り間違いが黙って「未分類」と読まれると、誰も理由を知らないまま
    // 指摘が投稿される — フェイルオープンの方向である。
    if (
      direction !== undefined &&
      direction !== null &&
      (typeof direction !== 'string' ||
        !DIRECTIONS.includes(direction as Direction))
    ) {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}].direction must be one of ${DIRECTIONS.join('|')} when present, got ${JSON.stringify(direction)}`,
      );
    }
    if (
      baseline !== undefined &&
      baseline !== null &&
      (typeof baseline !== 'string' ||
        !BASELINES.includes(baseline as Baseline))
    ) {
      throw new TypeError(
        `compose-review: deferredSuggestions[${i}].baseline must be one of ${BASELINES.join('|')} when present, got ${JSON.stringify(baseline)}`,
      );
    }
    return {
      file,
      ...(typeof line === 'number' ? { line } : {}),
      source: source as Source,
      severity: severity as Severity,
      ...(typeof direction === 'string'
        ? { direction: direction as Direction }
        : {}),
      ...(typeof baseline === 'string'
        ? { baseline: baseline as Baseline }
        : {}),
      title,
      ...(typeof locations === 'number' && locations > 0 ? { locations } : {}),
    };
  });
}

/**
 * The deferral channel's split, shared by the body composer and the ledger
 * marker: a `Critical` entry stays deferred only when the critical floor is
 * in effect AND its axes say `fails-closed` on `new-surface` (#10291); every
 * other Critical is RELOCATED into the body Criticals — it counts toward
 * `C`, blocks, and rides the machine ledger — and the rest defer. One
 * split, two readers, no parsing.
 *
 * `criticalDeferralLicensed` is the ENFORCEMENT reading of the floor
 * (`criticalFloorInEffect`), never the reporting one: this split moves a
 * blocker out of the posting set, and a posture the module had to guess at
 * must not do that. It is deliberately narrower than the Suggestion
 * licence — the rounds-2–5 code-age rule never defers a Critical.
 *
 * 日本語
 * 先送り経路の振り分け。本文の組み立て処理と台帳マーカーで共有する: `Critical` エントリが先送り
 * のままになるのは、クリティカル下限が有効で、かつ軸が `new-surface` 上の `fails-closed`（#10291）
 * の場合だけ。それ以外の Critical は本文の Critical に移し替えられ（RELOCATED）— `C` に数えられ、
 * ブロックし、機械用台帳に載る — 残りは先送りされる。振り分けは一つ、読み手は二つ、解析は無し。
 *
 * `criticalDeferralLicensed` は下限の「強制（ENFORCEMENT）」側の読み（`criticalFloorInEffect`）で
 * あり、報告側の読みではない: この振り分けはブロッカーを投稿集合から外すので、モジュールが推測する
 * しかなかった姿勢でそれをしてはならない。意図的に Suggestion の許可より狭くしてある —
 * ラウンド 2〜5 のコード年齢規則が Critical を先送りすることはない。
 */
function splitDeferralChannel(
  raw: unknown,
  criticalDeferralLicensed: boolean,
): {
  deferred: DeferredEntry[];
  relocated: string[];
  /**
   * The relocated entries themselves, parallel to `relocated`: the ledger
   * build stamps a relocated Critical's axes from the TYPED entry, never
   * by re-parsing the rendered line it posts as (#10291).
   *
   * 日本語
   * 移し替えられたエントリそのもの。`relocated` と並行した配列: 台帳の構築は、移し替えられた
   * Critical の軸を、投稿される描画済みの行を再解析するのではなく型付きエントリから刻む（#10291）。
   */
  relocatedEntries: DeferredEntry[];
  /** Relocated entries whose `source` is deterministic — no verifier owed. （`source` が決定的な移し替えエントリの件数 — 検証者は不要） */
  relocatedDeterministic: number;
} {
  const entries = toDeferredEntries(raw);
  const defers = (e: DeferredEntry): boolean =>
    e.severity !== 'Critical' ||
    (criticalDeferralLicensed && floorDefersCritical(e));
  const relocatedEntries = entries.filter((e) => !defers(e));
  return {
    deferred: entries.filter(defers),
    relocatedEntries,
    relocated: relocatedEntries.map(
      (e) =>
        `${mdField(boundDeferredLine(renderDeferredEntry(e)))} _(relocated from the deferral channel — a Critical is deferred only as fails-closed on new surface at a critical floor; this one posts)_`,
    ),
    relocatedDeterministic: relocatedEntries.filter((e) =>
      DETERMINISTIC_SOURCES.has(e.source),
    ).length,
  };
}

/**
 * The ONE statement of the floor normalisation, shared by the enforcement
 * gate below and `composeReviewBody`'s licence block. Both run over the same
 * `severityFloor` in a single compose call, feeding two decisions that must
 * agree (enforcement fires only where the deferral licence holds) — two
 * restatements is the predicate-drift class `lib/inline-counts.ts`'s header
 * exists to prevent.
 *
 * 日本語
 * 下限の正規化を述べる唯一の箇所で、下の強制ゲートと `composeReviewBody` の許可ブロックが共有する。
 * どちらも 1 回の compose 呼び出しの中で同じ `severityFloor` に対して動き、一致しなければならない
 * 2 つの判断（強制は先送り許可が成り立つ場合にのみ働く）に値を渡す — 2 回書き直すと、
 * `lib/inline-counts.ts` のヘッダーが防ぐために存在する「述語のずれ」類の問題になる。
 */
export function normalizeSeverityFloor(value: unknown): string | undefined {
  // A non-string reads as no floor rather than riding through as itself:
  // every consumer compares against the three literals, so a number or an
  // object already matched nothing — returning `undefined` for them keeps
  // that behaviour while letting the callers narrow from `string` instead
  // of `unknown` (a consumer comparing `unknown` to a literal is a
  // type-level trap this signature removes).
  //
  // 日本語
  // 文字列でない値は、そのまま通すのではなく「下限なし」と読む: すべての利用側は 3 つのリテラルと
  // 比較するので、数値やオブジェクトはもともと何にも一致しなかった — それらに `undefined` を返すことで
  // その挙動を保ちつつ、呼び出し側が `unknown` ではなく `string` から絞り込めるようにする
  // （`unknown` をリテラルと比較する利用側は、このシグネチャが取り除く型レベルの落とし穴である）。
  return typeof value === 'string' ? value.trim().toLowerCase() : undefined;
}

/**
 * Does the posting floor resolve to `critical` for the round being composed?
 *
 * The ONE statement of that rule. `floorEnforcedReroute` ACTS on it, moving
 * otherwise-postable Suggestions into the deferral channel; the convergence
 * rendering READS it so its handling advice never recommends a posture the
 * round is already running under — a paragraph telling the author to drop to
 * `--severity-floor critical` inside the very body whose floor-enforcement
 * note says Suggestions were already moved past that floor.
 *
 * 日本語
 * 作成中のラウンドについて、投稿下限が `critical` に解決されるか？
 *
 * その規則を述べる唯一の箇所。`floorEnforcedReroute` はこれに基づいて動き、本来投稿できる Suggestion を
 * 先送り経路へ移す。収束の描画はこれを読み、ラウンドがすでに動いている姿勢を勧めることがないようにする
 * — 下限強制の注記が「Suggestion はすでにその下限を越えて移された」と言っている本文の中で、
 * 作者に `--severity-floor critical` へ下げるよう勧める段落、という矛盾を防ぐ。
 */
export function criticalFloorKind(
  severityFloor: unknown,
  contextUnavailable: boolean,
  prevRound: number,
  signalEngaged?: boolean,
  fixAuditPlan?: boolean,
): CriticalFloorKind | undefined {
  // The REPORTING reading, and it folds an absent or unrecognisable floor
  // into `auto` the way `composeReviewBody` already does ("A floor the
  // module does not recognise — absent, null, or a model-transcribed
  // spelling drift — is folded into ONE state"). The value is model-written
  // and the SKILL's field list is prefaced "omit what does not apply", so
  // absence is reachable — and reading it as "no floor at all" made the
  // round advise dropping to a floor SKILL Step 6's prose posture already
  // had it running under, which is the exact failure this predicate exists
  // to prevent.
  //
  // Deliberately NOT shared with the enforcement reading below. Enforcement
  // moves findings out of the posting set, and doing that on a posture this
  // module had to guess at is the direction that loses work; the fail-open
  // there is pre-existing and stays.
  //
  // 日本語
  // これは「報告（REPORTING）」側の読みであり、`composeReviewBody` がすでにしているのと同じように、
  // 無い・認識できない下限を `auto` に畳み込む（「モジュールが認識しない下限 — 無い、null、またはモデルが
  // 書き写した綴りのずれ — は一つの状態に畳み込む」）。値はモデルが書き、SKILL のフィールド一覧の冒頭には
  // 「該当しないものは省略」とあるので、欠落は実際に起こりうる — それを「下限が一切ない」と読むと、
  // SKILL Step 6 の散文の姿勢ですでにその下限で動いているラウンドに対し、その下限へ下げるよう勧めて
  // しまっていた。これはこの述語が防ぐために存在するまさにその失敗である。
  //
  // 下の強制側の読みとは意図的に共有しない。強制は指摘を投稿集合から外すので、このモジュールが
  // 推測するしかなかった姿勢でそれを行うのは作業を失う方向である。そこにあるフェイルオープンは
  // 以前からのもので、そのまま残す。
  const raw = normalizeSeverityFloor(severityFloor);
  // Only genuine ABSENCE folds — a present-but-unrecognisable value is a
  // state this module cannot read, and folding THAT made the body contradict
  // itself: the volume advice said the round "already resolves to a critical
  // posting floor" while the deferral-licence clause in the same body said
  // the floor carried no recognisable value and the enforcement backstop —
  // strict on purpose — moved nothing. The wrong stamp then became the next
  // round's comparison baseline.
  //
  // 日本語
  // 本当に「無い」場合だけ畳み込む — 存在するが認識できない値は、このモジュールが読めない状態であり、
  // それを畳み込むと本文が自己矛盾した: 量に関する助言は、ラウンドは「すでに critical の投稿下限に
  // 解決されている」と言い、同じ本文の先送り許可の節は、下限に認識できる値が無く、強制の安全網
  // （意図的に厳格）は何も動かさなかったと言っていた。誤ったスタンプはその後、次のラウンドの比較の
  // 基準線になった。
  const absent = severityFloor === undefined || severityFloor === null;
  const floor =
    raw === 'critical' || raw === 'suggestion' || raw === 'auto'
      ? raw
      : absent
        ? 'auto'
        : undefined;
  return floorResolvesCritical(
    floor,
    contextUnavailable,
    prevRound,
    signalEngaged,
    fixAuditPlan,
  );
}

/**
 * Whether the floor resolves to `critical` for ENFORCEMENT — strict, so a
 * posture the state never named cannot move a finding out of the posting
 * set. `floorEnforcedReroute` acts on this; the reporting reading above is
 * what the round says about itself.
 *
 * The residual-risk signal (#9410) reads THIS one, not the reporting
 * reading: its "the severity floor will not converge this loop" claim is
 * about Suggestions actually having left the posting set, which is what a
 * strict reading is. Shared rather than restated for the reason the whole
 * pair exists — two spellings of one predicate is the drift class
 * `normalizeSeverityFloor` above was extracted to prevent.
 *
 * 日本語
 * 下限が「強制（ENFORCEMENT）」の意味で `critical` に解決されるか — 厳格版。状態が一度も名指し
 * していない姿勢によって、指摘が投稿集合から外されることがないようにする。`floorEnforcedReroute` は
 * これに基づいて動く。上の報告側の読みは、ラウンドが自分自身について述べる内容である。
 *
 * 残留リスク信号（#9410）は報告側ではなくこちらを読む: その「重大度の下限ではこのループは収束しない」
 * という主張は、Suggestion が実際に投稿集合から外れたことについてのものであり、それが厳格な読みだからである。
 * 書き直さず共有するのは、この組が存在する理由そのもの — 一つの述語を 2 通りに綴るのは、上の
 * `normalizeSeverityFloor` を抽出して防いだ「ずれ」の類である。
 * 【補足】戻り値は boolean。floorResolvesCritical() が undefined 以外（どの理由で critical になったか）を返せば true。
 */
export function criticalFloorInEffect(
  severityFloor: unknown,
  contextUnavailable: boolean,
  prevRound: number,
  signalEngaged?: boolean,
  fixAuditPlan?: boolean,
): boolean {
  return (
    floorResolvesCritical(
      normalizeSeverityFloor(severityFloor),
      contextUnavailable,
      prevRound,
      signalEngaged,
      fixAuditPlan,
    ) !== undefined
  );
}

/** Does this resolved floor mean `critical` for the round after `prevRound`? （解決済みの下限は、`prevRound` の次のラウンドにとって `critical` を意味するか？ 意味するならその種別を返す） */
function floorResolvesCritical(
  floor: string | undefined,
  contextUnavailable: boolean,
  prevRound: number,
  signalEngaged?: boolean,
  fixAuditPlan?: boolean,
): CriticalFloorKind | undefined {
  // `prevRound` is the PREVIOUS posted round, so the review being composed
  // is `prevRound + 1` — spelled out because the equivalent `prevRound >= 5`
  // reads as a fencepost error against SKILL Step 6's "from round 6 it is
  // critical".
  //
  // 日本語
  // `prevRound` は「前回投稿された」ラウンドなので、作成中のレビューは `prevRound + 1` — わざわざ
  // 書き出しているのは、等価な `prevRound >= 5` だと SKILL Step 6 の「ラウンド 6 からは critical」に
  // 対する差分 1 の誤り（fencepost error）に見えてしまうからである。
  const thisRound = prevRound + 1;
  if (floor === 'critical') return 'explicit';
  if (
    floor === 'auto' &&
    !contextUnavailable &&
    thisRound >= CRITICAL_FLOOR_ROUND
  ) {
    return 'auto-resolved';
  }
  // The signal-driven early trigger (#9903): the convergence diagnosis's
  // own not-falling trend, sustained for the streak's bar of consecutive
  // rounds, engages the floor ahead of the round-6 schedule — the tool
  // acting on the `stem-surface` advice it already prints. Same fail-open
  // shape as the schedule arm: the round unknowable (context-unavailable)
  // disengages it, and it lives ONLY in the `auto` arm — an explicit
  // `suggestion` floor is the operator turning the posture off, streak or
  // no streak.
  //
  // 日本語
  // 信号駆動の早期トリガー（#9903）: 収束診断自身の「下がらない」傾向が、連続ラウンド数の基準
  // （streak の閾値）だけ続くと、ラウンド 6 の予定より前に下限を発動させる — ツールがすでに出力している
  // `stem-surface` の助言に自ら従うということ。予定ベースの分岐と同じフェイルオープンの形: ラウンドが
  // 分からない（context-unavailable）場合は解除し、`auto` の分岐の中にだけ存在する — 明示的な
  // `suggestion` 下限は、streak の有無にかかわらず運用者が姿勢をオフにしたということである。
  if (floor === 'auto' && !contextUnavailable && signalEngaged === true) {
    return 'auto-signaled';
  }
  // The fix-audit arm (#10104): the PLAN records that the capture resolved
  // this round's posture to critical from the same side-file facts the two
  // arms above read — and the round's SHAPE was spent on that resolution
  // (narrowed fan-out, narrowed waves).
  // Where the arms above cannot re-derive it — a context-unavailable
  // compose, or a side file rewritten between capture and compose — the
  // plan's own record still resolves the floor, because the alternative is
  // the one combination nothing licenses: a round that narrowed its
  // coverage on the posture and then posts Suggestions in full, beside a
  // disclosure describing the posture it did not run. Gated on `auto`
  // exactly like the other arms: an explicit `suggestion` is the operator
  // turning the posture off, and it wins over a stale plan record.
  //
  // 日本語
  // fix-audit 分岐（#10104）: キャプチャが、上の 2 分岐が読むのと同じサイドファイルの事実から、
  // このラウンドの姿勢を critical に解決したことを計画（PLAN）が記録しており — ラウンドの形（SHAPE）も
  // その解決に費やされている（ファンアウトの縮小、ウェーブの縮小）。上の分岐がそれを再導出できない場合 —
  // context-unavailable の compose、またはキャプチャと compose の間にサイドファイルが書き換えられた場合 —
  // でも計画自身の記録が下限を解決する。そうしないと、何も許可していない唯一の組み合わせになるからだ:
  // その姿勢を前提にカバレッジを狭めたラウンドが、実行しなかった姿勢を説明する開示の横で Suggestion を
  // 全部投稿してしまう。他の分岐とまったく同じく `auto` で条件付けする: 明示的な `suggestion` は
  // 運用者が姿勢をオフにしたことであり、古い計画の記録より優先される。
  if (floor === 'auto' && fixAuditPlan === true) return 'auto-resolved';
  return undefined;
}

/**
 * The posting floor, enforced in code — the backstop for the posture SKILL
 * Step 6 resolves in prose.
 *
 * Step 6 tells the MODEL to route otherwise-postable Suggestions into the
 * deferral channel once the floor resolves to `critical` (an explicit
 * `--severity-floor critical`, or `auto` from round 6). A model instruction
 * is the layer of this pipeline that has failed at every boundary it
 * guarded (this file's own header history), and the floor is the OPERATOR'S
 * configured policy — moving a drafted Suggestion out of the inline set is
 * faithful execution of that policy, not a tool decision. So the move also
 * exists as code, here, where the drafts are already in hand.
 *
 * Enforcement fires ONLY where the deferral licence already holds: an
 * explicit `critical` floor at any round, `auto` at round ≥ 6, `auto`
 * with the flat-trend streak at its bar (#9903) — those two `auto` arms
 * only with the round knowable — or `auto` beside the plan's own fix-audit
 * record (#10104), which holds even context-unavailable and at round 1
 * because the capture already spent the round's shape on the resolution.
 * Everything else fails OPEN exactly as the
 * posture itself does — an unrecognisable floor, `auto` before round 6 with
 * the streak below its bar, `auto` in the context-unavailable state without
 * a fix-audit plan record (the round is unknowable), `--severity-floor
 * suggestion` (posture off): a
 * posting bar in doubt posts. The rounds-2–5
 * code-age rule stays model-side on purpose — it needs the worktree git
 * checks this module does not have.
 *
 * The entries are CONSTRUCTED typed rather than routed through
 * `toDeferredEntries`: that boundary validates a MODEL-written channel and
 * throws on malformed shapes, and a throw here would lose the whole round
 * over a comment this code itself chose to move (the cap-not-refusal
 * doctrine). A drafted comment that cannot yield a usable entry — no
 * path — is left inline instead (fail open; `submit`'s consistency gate
 * refuses pathless comments before anything posts anyway).
 *
 * 日本語
 * 投稿下限をコードで強制する — SKILL Step 6 が散文で解決する姿勢の安全網（backstop）。
 *
 * Step 6 はモデルに、下限が `critical` に解決されたら（明示的な `--severity-floor critical`、または
 * ラウンド 6 以降の `auto`）、本来投稿できる Suggestion を先送り経路に回すよう指示する。モデルへの指示は、
 * このパイプラインの中で、守っていたあらゆる境界で失敗してきた層であり（このファイル自身のヘッダーの
 * 経緯）、下限は運用者（OPERATOR）が設定したポリシーである — 起草された Suggestion をインライン集合
 * から外すのはそのポリシーの忠実な実行であって、ツールの判断ではない。だからこの移動は、起草済み
 * コメントがすでに手元にあるここでコードとしても存在する。
 *
 * 強制が働くのは、先送りの許可がすでに成り立つ場合だけ: 任意のラウンドでの明示的な `critical` 下限、
 * ラウンド 6 以上の `auto`、平坦傾向の streak が閾値に達した `auto`（#9903） — この 2 つの `auto` 分岐は
 * ラウンドが分かる場合のみ — または計画自身の fix-audit 記録を伴う `auto`（#10104）。最後のものは
 * context-unavailable でもラウンド 1 でも成り立つ。キャプチャがすでにラウンドの形をその解決に
 * 費やしているからである。それ以外はすべて、姿勢そのものと同じくフェイルオープン — 認識できない下限、
 * streak が閾値未満でラウンド 6 より前の `auto`、fix-audit 記録の無い context-unavailable 状態の `auto`
 * （ラウンドが分からない）、`--severity-floor suggestion`（姿勢オフ）: 投稿の基準が疑わしければ投稿する。
 * ラウンド 2〜5 のコード年齢規則は意図的にモデル側に残す — このモジュールが持たないワークツリーでの
 * git チェックが必要だからである。
 *
 * エントリは `toDeferredEntries` を通さず、型付きで「構築」する: その境界はモデルが書いた経路を検証し、
 * 不正な形で例外を投げる。ここで投げると、このコード自身が移すと決めたコメントのせいでラウンド全体を
 * 失うことになる（「拒否ではなく上限で抑える」原則）。使えるエントリを作れない起草コメント — パスが
 * 無いもの — はインラインのまま残す（フェイルオープン。どのみち `submit` の整合性ゲートが投稿前に
 * パスの無いコメントを拒否する）。
 * 【補足】戻り値 `indices` は drafted 配列から外すコメントの添字、`entries` はその代わりに先送り
 * 一覧へ入れる DeferredEntry。呼び出し側はこの 2 つを使ってインライン集合と先送り集合を組み替える。
 */
export function floorEnforcedReroute(
  severityFloor: unknown,
  contextUnavailable: boolean,
  prevRound: number,
  drafted: ReadonlyArray<{ path?: unknown; line?: unknown; body?: unknown }>,
  signalEngaged?: boolean,
  fixAuditPlan?: boolean,
): { indices: number[]; entries: DeferredEntry[] } {
  if (
    !criticalFloorInEffect(
      severityFloor,
      contextUnavailable,
      prevRound,
      signalEngaged,
      fixAuditPlan,
    )
  ) {
    return { indices: [], entries: [] };
  }
  const indices: number[] = [];
  const entries: DeferredEntry[] = [];
  drafted.forEach((c, i) => {
    const sev = severityOf(c);
    if (sev === null) return;
    const body = typeof c.body === 'string' ? c.body : '';
    const claim = carriedClaimLine(body);
    // The Critical arm (#10291): a blocker leaves the posting set only when
    // the review itself classified it, on the claim line, as fails-closed on
    // new surface — the ONE combination the floor defers. Untagged,
    // half-tagged or self-contradicting claims stay inline: the backstop
    // never guesses a Critical out of the posting set. No deterministic
    // carve-out on this arm — the axis pair is an explicit classification,
    // and a `[probe]` beside it says only how the finding was confirmed.
    //
    // 日本語
    // Critical の分岐（#10291）: ブロッカーが投稿集合から外れるのは、レビュー自身がクレーム行の上で
    // それを new surface 上の fails-closed と分類した場合だけ — 下限が先送りする唯一の組み合わせ。
    // タグなし・片方だけ・自己矛盾のクレームはインラインに残る: 安全網が Critical を推測で投稿集合から
    // 外すことはない。この分岐には決定的ソースの除外は無い — 軸の組は明示的な分類であり、横にある
    // `[probe]` は指摘がどう確認されたかを言っているだけだからである。
    const critical = sev === 'critical';
    if (critical && !floorDefersCritical(axesOfClaim(claim))) return;
    // The floor excludes deterministic findings — by their source (SKILL
    // Step 6: a `[build]`/`[test]`/`[probe]` finding is pre-confirmed and
    // the posture leaves it inline at any floor). The inline channel
    // carries no source field, so the tag convention decides, through the
    // same predicate the body-Critical scan reads deterministic by — but
    // over the CLAIM LINE only, never the whole body: the body's tail is
    // writable surface the state controls (the attribution footer is built
    // from the model-written `modelId` and appended before this predicate
    // runs at the submit boundary), and a whole-body match handed that
    // surface a kill-switch — one `[test]` in a footer carved out every
    // drafted Suggestion at once. A first-line prose mention still reads
    // deterministic and stays inline — the fail-open direction of every
    // other arm here — but the window is one line the tag convention owns,
    // not the entire comment.
    //
    // 日本語
    // 下限は決定的な指摘を、そのソースによって除外する（SKILL Step 6: `[build]`/`[test]`/`[probe]` の指摘は
    // 事前確認済みで、姿勢はどの下限でもそれをインラインに残す）。インライン経路はソースのフィールドを
    // 持たないので、タグの慣習が決める。本文 Critical の走査が決定的かどうかを読むのと同じ述語を使うが —
    // 本文全体ではなくクレーム行だけに対して: 本文の末尾は状態が制御する書き込み可能な面であり（帰属
    // フッターはモデルが書いた `modelId` から作られ、submit の境界でこの述語が動く前に付け足される）、
    // 本文全体で一致させるとその面にキルスイッチを渡すことになった — フッター中の `[test]` 1 つで、
    // 起草された Suggestion すべてが一度に除外された。1 行目の散文で言及されている場合はやはり決定的と
    // 読まれインラインに残る — ここの他のすべての分岐と同じフェイルオープンの方向 — が、窓はタグの慣習が
    // 所有する 1 行だけであり、コメント全体ではない。
    if (!critical && claim !== null && DETERMINISTIC_TAG_RE.test(claim)) return;
    const file =
      typeof c.path === 'string' && c.path.trim() !== '' ? c.path : null;
    if (file === null) return;
    // A moved Critical keeps the source its claim line's head slot declares,
    // so a `[probe]`-confirmed one is not charged a second verifier delivery
    // it never owed; the Suggestion arm never reaches here with a tag.
    //
    // 日本語
    // 移された Critical は、クレーム行の先頭スロットが宣言するソースを保持する。これにより
    // `[probe]` で確認済みのものに、本来不要な 2 度目の検証者の成果物を課さずに済む。Suggestion の分岐が
    // タグ付きでここに来ることはない。
    const head = readClaimHead(claim ?? '');
    // The title carries the WHOLE marker-stripped body, collapsed to one
    // line — not just the claim line: the skill mandates multi-line
    // Suggestion bodies (failure scenario, suggested fix), and a moved
    // comment's body leaves every posted surface, so a first-line-only
    // title silently dropped the proposed fix from the record. The render
    // bound (`boundDeferredLine`) still caps the line; the forged-footer
    // strip keeps an appended attribution out of the record. A carried id
    // (`R2-4: …`) stays at the front so the human record keeps the
    // cross-round identity; an all-marker comment gets the same locatable
    // fallback the ledger builder uses.
    // A moved Critical's record drops the tags the entry now carries as
    // fields — the axis pair, and the source tag it was read from — so the
    // rendered line does not spell them twice. From the claim line's HEAD
    // SLOT only: a bracketed axis word in the body prose ("not a
    // [regression] — the surface is new") is the record's own text, and
    // the deferral line is the moved blocker's only published surface.
    //
    // 日本語
    // タイトルにはマーカーを除去した本文「全体」を 1 行に潰して載せる — クレーム行だけではない: スキルは
    // Suggestion の本文を複数行（失敗シナリオ、修正案）にするよう義務付けており、移されたコメントの本文は
    // 投稿されるあらゆる面から消えるので、1 行目だけのタイトルでは提案された修正が黙って記録から
    // 落ちていた。描画上限（`boundDeferredLine`）は引き続き行を抑え、偽造フッターの除去は付け足された
    // 帰属を記録に入れない。引き継がれた id（`R2-4: …`）は先頭に残り、人間向けの記録がラウンドをまたいだ
    // 同一性を保つ。マーカーしかないコメントには、台帳ビルダーが使うのと同じ位置を特定できる代替文を与える。
    // 移された Critical の記録からは、エントリがフィールドとして持つようになったタグ — 軸の組と、読み取り元の
    // ソースタグ — を落とし、描画行で二重に綴らないようにする。クレーム行の先頭スロットからのみ: 本文の
    // 散文中の角括弧付きの軸の語（「[regression] ではない — 面は新規」）は記録自身の文章であり、
    // 先送り行は移されたブロッカーの唯一の公開面だからである。
    const stripped = markerStrippedBody(body) ?? '';
    const nl = stripped.indexOf('\n');
    const first = nl === -1 ? stripped : stripped.slice(0, nl);
    // A body whose content opens as an indented code block has NO claim
    // line (`carriedClaimLine` reads none, the thread matcher carries no
    // id) — the record says so in front, so the collapsed title cannot
    // lead with an id token the other readers never read (#9940 review,
    // round 28).
    // Decided on the same projection the TITLE is built from, not on the
    // first PHYSICAL line: `collapseToLine` drops trim-empty segments, so
    // a body whose first line is only an NBSP or a BOM put no prefix in
    // front and let the NEXT line's ledger id lead the title — a title
    // claiming an id the claim-line read cannot see, which the repost
    // join then refuses the whole post over (#9940 review, round 31).
    //
    // 日本語
    // 内容がインデントされたコードブロックで始まる本文にはクレーム行が無い（`carriedClaimLine` は何も読まず、
    // スレッド照合も id を持たない） — 記録の先頭にその旨を書き、潰したタイトルが他の読み手の読まない
    // id トークンで始まることがないようにする（#9940 のレビュー、ラウンド 28）。
    // 物理的な 1 行目ではなく、タイトルを作るのと同じ射影で判断する: `collapseToLine` は空白だけの区切りを
    // 落とすので、1 行目が NBSP や BOM だけの本文は接頭辞を付けず、次の行の台帳 id がタイトルの先頭に
    // 来てしまっていた — クレーム行の読み取りからは見えない id を主張するタイトルであり、再投稿の結合が
    // それを理由に投稿全体を拒否する（#9940 のレビュー、ラウンド 31）。
    const quotedCode = claim === '' && stripped.trim() !== '';
    const record = quotedCode
      ? `(quoted code) ${first.trim()}`
      : critical
        ? readClaimHead(first).stripped.replace(head.sourceText ?? '', '')
        : first;
    // Strip again AFTER the fold — the collapsed line is the shape that
    // posts, for the reason toDeferredEntries states.
    //
    // 日本語
    // 畳んだ後にもう一度除去する — 投稿されるのは潰した行の形だから。理由は toDeferredEntries に書いたとおり。
    const title = stripReviewFooterLine(
      collapseToLine(
        stripReviewFooter(record + (nl === -1 ? '' : stripped.slice(nl))),
      ),
    );
    indices.push(i);
    entries.push({
      file,
      ...(typeof c.line === 'number' &&
      Number.isSafeInteger(c.line) &&
      c.line > 0
        ? { line: c.line }
        : {}),
      source: critical && head.source !== undefined ? head.source : 'review',
      severity: critical ? 'Critical' : 'Suggestion',
      ...(critical
        ? {
            direction: 'fails-closed' as const,
            baseline: 'new-surface' as const,
          }
        : {}),
      title: title !== '' ? title : '(comment carried no text)',
    });
  });
  return { indices, entries };
}

/**
 * Reads a PR's description body, given its `owner/repo` and number. The one
 * production implementation calls `gh pr view`; the bilingual fallback uses it
 * to recover the Han signal from the live PR when the plan does not carry it.
 *
 * 日本語
 * PR の説明本文を、`owner/repo` と番号から読む。本番実装は 1 つだけで `gh pr view` を呼ぶ。
 * 二言語フォールバックは、計画が漢字（Han）の信号を持っていない場合に、実際の PR からそれを
 * 回復するためにこれを使う。
 * 【補足】関数型の型エイリアス。Java の関数型インターフェースに相当し、テストではスタブを渡せる。
 */
export type PrBodyFetcher = (ownerRepo: string, prNumber: string) => string;

/**
 * One Step 6 `fixed` ruling: the retired entry's ledger id, and what closed
 * its mechanism — the `<what>` of the status table's `R1-2 fixed by <what>`.
 * `by` is a single line, capped like a ledger title: it becomes PR-facing
 * text (the reply `submit` leaves in the thread it resolves).
 *
 * 日本語
 * Step 6 の `fixed` 裁定 1 件: 退役したエントリの台帳 id と、その仕組みを閉じたもの — 状態表の
 * `R1-2 fixed by <what>` の `<what>`。`by` は 1 行で、台帳のタイトルと同様に上限で切る:
 * PR に表示されるテキスト（`submit` が解決するスレッドに残す返信）になるからである。
 */
export interface FixedFinding {
  id: string;
  by?: string;
}

// 【補足】compose-review の入力。大半はモデル（/review スキル）が書く状態 JSON（--state 等）から来るが、
// 一部（criticalsInline など）は CLI 境界がコメントファイルから数えて埋める「継ぎ目」で、JSON に含まれていたら拒否される。
export interface ComposeReviewInput {
  /**
   * Critical findings anchored as inline `comments` entries.
   *
   * A seam for the two CLI boundaries and the tests — NEVER a field of the
   * model-written state JSON. Both boundaries derive it from the drafted
   * comments (`compose-review --comments`, `submit`'s payload) and refuse it
   * when the JSON carries it: a count handed over beside the thing it counts
   * is a count that can disagree with it, and a dogfooded report-only run —
   * where nothing downstream recounts — moved its one Critical from
   * `bodyCriticals` to an inline comment, lost the count on the way, and this
   * function printed `Verdict: Approve` over a Critical the report listed.
   *
   * 日本語
   * インライン `comments` のエントリとしてアンカーされた Critical 指摘の件数。
   *
   * 2 つの CLI 境界とテストのための継ぎ目 — モデルが書く状態 JSON のフィールドでは決してない。
   * 両方の境界はこれを起草コメント（`compose-review --comments`、`submit` のペイロード）から導出し、
   * JSON がこれを持っていたら拒否する: 数える対象の横で渡される件数は、対象と食い違いうる件数であり、
   * 実際にドッグフーディングでのレポートのみの実行 — 下流で誰も数え直さない — が、唯一の Critical を
   * `bodyCriticals` からインラインコメントへ移し、その途中で件数を失い、この関数はレポートに Critical が
   * 載っているのに `Verdict: Approve` を出力した。
   */
  criticalsInline?: number;
  /** Suggestion findings anchored inline. Same seam, same refusal. （インラインにアンカーされた Suggestion 指摘の件数。同じ継ぎ目、同じ拒否） */
  suggestionsInline?: number;
  /**
   * Critical descriptions whose only copy lives in the review body — the
   * last-resort unmappable findings and 422-relocated ones. They count
   * toward `C` exactly like anchored Criticals.
   *
   * 日本語
   * 唯一の写しがレビュー本文にある Critical の説明 — 最終手段としてアンカーできなかった指摘と、
   * 422 エラーで移し替えられたもの。アンカーされた Critical とまったく同じく `C` に数える。
   */
  bodyCriticals?: string[];
  /**
   * Suggestions discarded as unanchorable (offline validation or 422). A
   * count, as the Step 7 prose prescribes; the list form that older skill
   * revisions wrote — `[]`, or one entry per discarded item — is accepted
   * and counted by its length.
   *
   * 日本語
   * アンカーできないとして破棄された Suggestion（オフライン検証または 422）。Step 7 の散文が規定するとおり
   * 件数で表す。古いスキルの版が書いていたリスト形式 — `[]`、または破棄項目ごとに 1 エントリ — も
   * 受け付け、その長さで数える。
   */
  suggestionsDiscarded?: number | readonly unknown[];
  /**
   * Suggestions this review confirmed but did not re-post because they are
   * already reported on the PR (a prior round, or a concurrent reviewer) —
   * one entry each, naming the finding and where it already lives, e.g.
   * `R1-1 precheck-pr pin — already reported (comment 3788857375)`. Distinct
   * from `suggestionsDiscarded`: these anchored fine, and rendering them
   * under the anchor-failure sentence posts a claim the resolver's output
   * contradicts. They still count toward `S` — a run must not read as
   * zero-finding because its findings were duplicates.
   *
   * 日本語
   * このレビューが確認したが、すでに PR 上で報告済み（前ラウンド、または並行するレビュアー）のため
   * 再投稿しなかった Suggestion — 1 件ごとに 1 エントリで、指摘とそれがすでにある場所を示す。例:
   * `R1-1 precheck-pr pin — already reported (comment 3788857375)`。`suggestionsDiscarded` とは別物:
   * これらは問題なくアンカーできたのであり、アンカー失敗の文の下に描画すると、解決処理の出力と矛盾する
   * 主張を投稿することになる。これらも `S` に数える — 指摘が重複だったからといって、実行が指摘ゼロ件と
   * 読まれてはならない。
   */
  suggestionsDroppedAsDuplicates?: string[];
  /**
   * The findings the convergence posture deferred — Step 6's round-aware
   * posting discipline (from round 6 — or earlier once the flat-trend
   * streak engages the floor, #9903 — or under an explicit
   * `--severity-floor critical`, and the rounds-2-5 code-age rule). TYPED
   * entries — see
   * `DeferredEntry`: otherwise-postable high-confidence Suggestions belong
   * here, and — at a floor in effect — a Critical whose axes are
   * fails-closed on new-surface (#10291); any other `Critical` is relocated
   * into the body Criticals, a `Nice to have` is refused; low-confidence
   * findings stay terminal-only and never enter the state). They are neither drafted inline nor counted
   * toward `S` — a deferral must not regenerate a review round — but they
   * must not vanish either: the body renders them as a disclosed,
   * NON-capping list, so the record survives on the PR while the round
   * stays convergent. A deferral never withholds the ledger anchor: it is a
   * posting decision, not unreviewed scope.
   *
   * 日本語
   * 収束姿勢が先送りした指摘 — Step 6 のラウンドを意識した投稿規律（ラウンド 6 から — 平坦傾向の streak が
   * 下限を発動させればそれより早く、#9903 — または明示的な `--severity-floor critical` の下で、加えて
   * ラウンド 2〜5 のコード年齢規則）。型付きエントリ — `DeferredEntry` 参照: 本来投稿できる高確信度の
   * Suggestion がここに入り、また — 下限が有効なときは — 軸が new-surface 上の fails-closed である
   * Critical（#10291）も入る。それ以外の `Critical` は本文の Critical に移し替えられ、`Nice to have` は
   * 拒否される。低確信度の指摘は端末表示のみで状態には入らない。これらはインラインに起草されず `S` にも
   * 数えない — 先送りがレビューラウンドを再発生させてはならない — が、消えてもならない: 本文はこれらを
   * 開示された、上限を課さない（NON-capping）一覧として描画するので、ラウンドは収束しつつ記録は PR に残る。
   * 先送りが台帳アンカーを保留することはない: それは投稿の判断であって、未レビューの範囲ではない。
   */
  deferredSuggestions?: DeferredEntry[];
  /**
   * The UNRESOLVED posting floor from the Step 1 verdict (`critical`,
   * `suggestion`, or the literal `auto`) — never the level `auto` resolved
   * to this round: the module resolves `auto` itself from the side-file
   * round, and a pre-resolved `suggestion` is indistinguishable from the
   * operator's posture-off override (a shipped regression, closed in round
   * 5). Carried so the deferral channel's precondition is checkable:
   * deferrals are legitimate under a
   * `critical` floor at any round, and under `auto` from round 2 (the
   * code-age rule) — never under an explicit `suggestion` floor (the
   * operator turned the posture off), never on round 1 of `auto` (no
   * posture, no age reference), never under `auto` in the
   * context-unavailable state (the round is unknowable), and never ABSENT
   * beside a non-empty deferral list: the field ships in the same PR as the
   * channel, so omission is fail-closed — a dropped echo must not silently
   * re-license what an explicit `suggestion` floor forbade. Unlicensed
   * shapes cap; they never throw.
   *
   * 日本語
   * Step 1 の判定から来る「未解決（UNRESOLVED）」の投稿下限（`critical`、`suggestion`、またはリテラルの
   * `auto`） — このラウンドで `auto` が解決された結果のレベルでは決してない: モジュールはサイドファイルの
   * ラウンドから `auto` を自分で解決するし、事前に解決された `suggestion` は運用者が姿勢をオフにした
   * 上書きと区別できない（出荷された退行で、ラウンド 5 で修正済み）。先送り経路の前提条件を検査できる
   * ように持ち回る: 先送りが正当なのは、任意のラウンドでの `critical` 下限、およびラウンド 2 以降の `auto`
   * （コード年齢規則）の下 — 明示的な `suggestion` 下限の下（運用者が姿勢をオフにした）、`auto` の
   * ラウンド 1（姿勢も年齢の基準も無い）、context-unavailable 状態の `auto`（ラウンドが分からない）では
   * 決して正当でなく、空でない先送り一覧の横でこのフィールドが無い（ABSENT）場合も正当でない: この
   * フィールドは経路と同じ PR で出荷されたので、欠落はフェイルクローズ — 落ちたエコーが、明示的な
   * `suggestion` 下限が禁じたものを黙って再許可してはならない。許可されない形は上限で抑え、例外は投げない。
   */
  severityFloor?: 'critical' | 'suggestion' | 'auto';
  /**
   * This round's convergence census, from SKILL Step 6's fix-induced rule:
   * `fresh` is how many findings first appear this round, `induced` how many
   * of those the fix-induced rule ATTRIBUTED to the change that answered a
   * previous entry. Attributed, not merely on-new-lines: a pull request whose
   * author pushed a feature between rounds has most of its new findings on
   * new lines and created none of them out of the review, so a bar built on
   * the looser number would block a pull request for growing.
   *
   * The model OBSERVES; this module DECIDES. Splitting it that way is not
   * ceremony: the census needs the worktree's git and the previous round's
   * age reference, which only the orchestrator holds, while the threshold and
   * the streak need the side file and the marker, which only this module
   * holds — and a verdict computed where the prose is written is a verdict
   * the prose can talk out of. Absent on every non-PR target, on a skill
   * revision that predates the field, and whenever the age reference was
   * unusable; absence carries the streak forward untouched rather than
   * resetting it, because "not measured" is not "measured and converging".
   *
   * 日本語
   * このラウンドの収束の集計。SKILL Step 6 の fix-induced（修正起因）規則から来る: `fresh` はこのラウンドで
   * 初めて現れた指摘の数、`induced` はそのうち fix-induced 規則が「前のエントリに応えた変更」に帰属
   * （ATTRIBUTED）させた数。単に新しい行にあるというだけではなく帰属させたもの: ラウンドの間に作者が
   * 機能を追加した PR では、新しい指摘の大半は新しい行にあるが、どれもレビューから生じたものではない
   * ので、緩い方の数で基準を作ると、PR が大きくなったことを理由にブロックしてしまう。
   *
   * モデルは「観察」し、このモジュールが「判断」する。このように分けるのは儀式ではない: 集計には
   * ワークツリーの git と前ラウンドの年齢の基準が必要で、それを持つのはオーケストレーターだけ。一方、
   * 閾値と streak にはサイドファイルとマーカーが必要で、それを持つのはこのモジュールだけ — そして、
   * 散文が書かれる場所で計算された判定は、散文が言いくるめられる判定である。PR 以外のすべてのターゲット、
   * このフィールドより古いスキルの版、年齢の基準が使えなかった場合には存在しない。欠落時は streak を
   * リセットせずそのまま引き継ぐ。「測定されていない」は「測定されて収束している」ではないからである。
   */
  convergence?: { fresh?: unknown; induced?: unknown };
  /**
   * Existing Criticals already on the PR whose Step 6 re-check landed on
   * `cannot tell` — one line each (location + what could not be decided).
   * Not counted in `C` (the review did not confirm them), but their
   * presence forbids an approval.
   *
   * 日本語
   * PR 上にすでにある Critical のうち、Step 6 の再確認が `cannot tell`（判断できない）になったもの —
   * 1 件 1 行（場所 + 何が判断できなかったか）。`C` には数えない（レビューが確認していない）が、
   * 存在するだけで承認（Approve）は禁止される。
   */
  cannotTellCriticals?: string[];
  /**
   * One entry per blocker in `pr-context`'s machine-readable inventory
   * (`qwen-review-pr-<n>-context-blockers.json`): `{key, ruling}`, the key
   * copied verbatim from the inventory (`comment:<id>` / `review:<id>`),
   * the ruling one of `fixed` | `still-stands` | `cannot-tell` |
   * `superseded`. The inventory is the mechanical FLOOR of the Step 6
   * re-check walk — the walk may rule on more (semantic blockers the
   * signal test does not catch), never on less. `compose-review`
   * cross-checks the two: an inventory item with no entry here caps the
   * verdict at COMMENT as unreviewed scope, so a skipped walk cannot ship
   * a `C=0` claim past a blocker it never ruled on (measured; DESIGN.md —
   * The blocker the re-check never ruled (PR #15974)). The rulings
   * themselves decide nothing here — a `fixed` blocker's thread lifecycle
   * rides `fixedFindings`, a `cannot-tell` one's cap rides
   * `cannotTellCriticals`, a still-standing one re-posts as a Critical;
   * this field is the ACCOUNTING that proves the walk happened. Absent
   * when the inventory is absent (older CLI, pr-context never ran) — the
   * gate is inert then, exactly as the script-lint gate is inert without
   * its report.
   *
   * 日本語
   * `pr-context` の機械可読な一覧（`qwen-review-pr-<n>-context-blockers.json`）中のブロッカー 1 件ごとに
   * 1 エントリ: `{key, ruling}`。key は一覧からそのままコピー（`comment:<id>` / `review:<id>`）、ruling は
   * `fixed` | `still-stands` | `cannot-tell` | `superseded` のいずれか。一覧は Step 6 の再確認の巡回の
   * 機械的な「下限」 — 巡回はそれ以上（信号テストが拾わない意味的なブロッカー）について裁定してよいが、
   * それ未満であってはならない。`compose-review` は両者を突き合わせる: ここにエントリの無い一覧項目は、
   * 未レビューの範囲として判定を COMMENT に抑える。これにより、巡回を飛ばしても、一度も裁定していない
   * ブロッカーを越えて `C=0` の主張を出荷できない（実測。DESIGN.md — The blocker the re-check never
   * ruled (PR #15974)）。裁定自体はここでは何も決めない — `fixed` のブロッカーのスレッドの扱いは
   * `fixedFindings` に、`cannot-tell` の上限は `cannotTellCriticals` に乗り、still-standing のものは
   * Critical として再投稿される。このフィールドは巡回が行われたことを証明する「帳簿」である。一覧が
   * 無い場合（古い CLI、pr-context が実行されなかった）は存在しない — そのときゲートは無効で、
   * レポートが無いときの script-lint ゲートが無効なのとまったく同じ。
   */
  blockerRulings?: Array<{ key?: unknown; ruling?: unknown }>;
  /**
   * The re-anchor protocol's lint refresh diff (PR #16001 review): the path
   * of the NEW head's full diff the round recomputed the executable-script
   * lint against (`script-lint --diff`, report rewritten at the derived
   * path). When present, the lint gate's freshness check hashes THIS diff
   * instead of the plan's captured diff — so a lint blocker the delta fixed
   * is gone from the recomposed body while one that still stands keeps
   * gating, and the original plan/coverage evidence stays fenced at the old
   * head. Absent on every ordinary round. A malformed value (non-string,
   * empty) fails closed as unreviewed scope; it never falls back to the old
   * basis, which would re-publish the stale report the refresh exists to
   * retire.
   *
   * 日本語
   * 再アンカー手順の lint 再計算用の差分（PR #16001 のレビュー）: ラウンドが実行可能スクリプトの lint を
   * 再計算した、新しい HEAD の完全な差分のパス（`script-lint --diff`。レポートは導出されたパスに書き直される）。
   * 存在すれば、lint ゲートの鮮度チェックは計画が取り込んだ差分ではなくこの差分をハッシュする —
   * これにより、差分で修正された lint ブロッカーは組み直した本文から消え、まだ有効なものは引き続き
   * ゲートし、元の計画/カバレッジの証拠は古い HEAD に固定されたまま残る。通常のラウンドでは存在しない。
   * 不正な値（文字列でない、空）は未レビューの範囲としてフェイルクローズする。古い基準に戻ることは
   * 決してない: それは、再計算が退役させるために存在する古いレポートを再公開することになるからである。
   */
  lintDiffPath?: string;
  /**
   * Step 6's `fixed` rulings — one `{id, by}` per finding whose mechanism
   * can no longer fire, the same ruling the status table renders as
   * `R1-2 fixed by <what>`. The id names the finding's thread: a
   * previous-round ledger entry, or any open thread whose root leads with
   * a ledger id — a blocker the open-Criticals re-check rules fixed
   * reaches here too, whether or not the ledger still carries it.
   *
   * Decides nothing HERE: a fixed entry already weighs nothing in the
   * verdict by its absence from every findings channel. The field exists
   * for `submit`'s thread lifecycle, which turns each ruling into the
   * one-line reply `R1-2 fixed by <what>` in the finding's original
   * thread and resolves that thread, in the same posting pass — without
   * it, a fixed finding retired from the ledger but left its thread open
   * forever, and the PR's unresolved list stopped meaning "still
   * standing" (#9906). Only a `fixed` ruling rides it — never a
   * `still stands`, `cannot tell`, `superseded`, or `fix-induced`
   * disposition, and never an id this round also re-reports as standing
   * (a drafted comment or body Critical leading with it — submit refuses
   * that contradiction; a mere mention of the id elsewhere in the state
   * is a cross-reference and is fine).
   *
   * 日本語
   * Step 6 の `fixed` 裁定 — 仕組みがもはや発火しえない指摘 1 件ごとに `{id, by}` を 1 つ。状態表が
   * `R1-2 fixed by <what>` と描画するのと同じ裁定。id は指摘のスレッドを指す: 前ラウンドの台帳エントリ、
   * またはルートが台帳 id で始まる任意の未解決スレッド — 未解決 Critical の再確認が fixed と裁定した
   * ブロッカーも、台帳がまだそれを持っているかどうかにかかわらずここに来る。
   *
   * ここでは何も決めない: fixed のエントリは、どの指摘経路にも存在しないことで、すでに判定に何の重みも
   * 持たない。このフィールドは `submit` のスレッドの扱いのために存在する。submit は各裁定を、指摘の元の
   * スレッドへの 1 行の返信 `R1-2 fixed by <what>` に変え、同じ投稿パスでそのスレッドを解決する — これが
   * 無いと、fixed の指摘は台帳からは退役してもスレッドは永久に未解決のまま残り、PR の未解決一覧が
   * 「まだ有効」を意味しなくなった（#9906）。これに乗るのは `fixed` 裁定だけ — `still stands`、
   * `cannot tell`、`superseded`、`fix-induced` の裁定は決して乗らず、このラウンドで有効として再報告する
   * id（その id で始まる起草コメントや本文 Critical — submit はその矛盾を拒否する。状態の他の場所で id に
   * 触れるだけなら相互参照であり問題ない）も乗らない。
   */
  fixedFindings?: FixedFinding[];
  /** Uncoverable chunks, e.g. `"chunk 5 (src/big.min.js)"`. （カバーできなかったチャンク。例: `"chunk 5 (src/big.min.js)"`） */
  uncoverableChunks?: string[];
  /**
   * Dimensions nobody reviewed. A bare name (`"security"`) means its agent
   * whiffed twice and gets the standard explanation; an entry carrying its
   * own reason after an em-dash (`"issue-fidelity — linked issue #123 could
   * not be fetched"`) is rendered verbatim.
   *
   * 日本語
   * 誰もレビューしなかった観点（dimension）。名前だけ（`"security"`）なら、その担当エージェントが
   * 2 回失敗したことを意味し標準の説明が付く。em ダッシュの後に自前の理由を持つエントリ
   * （`"issue-fidelity — linked issue #123 could not be fetched"`）はそのまま描画される。
   */
  unreviewedDimensions?: string[];
  /**
   * The plan report from Step 1.
   *
   * Coverage is derived from it plus the harness's transcripts — it is not an
   * input. See the recomputation below for why a caller does not get to say
   * whether the diff was read.
   *
   * 日本語
   * Step 1 の計画レポート。
   *
   * カバレッジはこれとハーネスのトランスクリプト（エージェントの実行記録）から導出される — 入力ではない。
   * 差分が読まれたかどうかを呼び出し側に言わせない理由は、下の再計算処理を参照。
   */
  planPath?: string;
  /**
   * The cumulative reverse-audit findings file at loop end — the same file
   * every round's `agent-prompt --findings` received, after the final merge.
   * compose-review reads it itself for the one fact Step 6's confirmed-only
   * read is otherwise a model's word on: whether any entry still carries the
   * `— [unverified]` tag. A surviving tag means no verifier ever ruled on
   * that entry, and the verdict is capped whether or not the report excluded
   * it. A path that does not read fails closed — "could not show" and "was
   * not" read the same to the person the verdict posts at. Omitted, the
   * check is off: every non-high review, which runs no Step 5.
   *
   * 日本語
   * ループ終了時点の累積リバース監査（reverse-audit）指摘ファイル — 各ラウンドの
   * `agent-prompt --findings` が受け取ったのと同じファイルの、最終マージ後の状態。compose-review は、
   * Step 6 の「確認済みのみ」の読み取りではモデルの言葉に頼るしかない一つの事実 — `— [unverified]` タグが
   * 残っているエントリがあるか — のために、これを自分で読む。タグが残っていれば、そのエントリについて
   * 検証者が一度も裁定していないことを意味し、レポートがそれを除外したかどうかにかかわらず判定は上限で
   * 抑えられる。読めないパスはフェイルクローズ — 判定が投稿される相手にとって「示せなかった」と
   * 「そうではなかった」は同じに読める。省略時はチェックが無効: Step 5 を実行しない high 以外のすべてのレビュー。
   */
  findingsPath?: string;
  /**
   * The decided-stop re-rule (SKILL Step 1's stop branches): the capture
   * decided there is nothing to review, and the orchestrator re-ruled the
   * cache ledger's OPEN Criticals against the current tree. One entry per
   * open ledger Critical, under its ledger id, with the Step 6 ruling.
   *
   * Machine-checked for completeness before anything is granted: the set of
   * ids here must equal the set of open Critical ids in the ledger the
   * plan's `cachePath` names — both directions — and every `still-stands`
   * ruling must have a matching body Critical carrying its id while
   * `fixed`/`superseded` ones must not. Any mismatch throws; a model cannot
   * drop a blocker by omitting its row, and cannot resurrect one the ledger
   * never held. The grant additionally requires the plan to carry the
   * capture's own `nothingToReview` field (no full-round plan does) and —
   * under a `review run` parent, which publishes a run id — the runId-fenced
   * stop sidecar the same capture wrote.
   *
   * Granted, it exempts the round from the agent-transcript floors: no
   * agents ran, so no transcripts, receipts, verifiers or script-lint
   * evidence exist or CAN exist — demanding them is an unsatisfiable cap.
   * The verify floor is covered by the completeness check itself: every
   * posted blocker is a re-assertion, under its original id, of a finding a
   * previous full round verified.
   *
   * 日本語
   * 決定済み停止の再裁定（SKILL Step 1 の停止分岐）: キャプチャがレビューするものは無いと決定し、
   * オーケストレーターがキャッシュ台帳の未解決 Critical を現在のツリーに対して再裁定したもの。
   * 台帳の未解決 Critical 1 件ごとに、その台帳 id と Step 6 の裁定を持つエントリを 1 つ。
   *
   * 何かを付与する前に完全性を機械的に検査する: ここの id 集合は、計画の `cachePath` が指す台帳中の
   * 未解決 Critical の id 集合と — 両方向で — 一致しなければならず、各 `still-stands` 裁定にはその id を
   * 持つ本文 Critical が対応し、`fixed`/`superseded` には対応してはならない。不一致はすべて例外を投げる:
   * モデルは行を省くことでブロッカーを落とせず、台帳に無かったものを復活させることもできない。付与には
   * さらに、計画がキャプチャ自身の `nothingToReview` フィールドを持つこと（フルラウンドの計画は持たない）
   * と — 実行 ID を公開する `review run` 親の下では — 同じキャプチャが書いた、runId で守られた停止
   * サイドカーが必要。
   *
   * 付与されると、そのラウンドはエージェントのトランスクリプトに関する下限から免除される: エージェントは
   * 走っていないので、トランスクリプト・受領記録・検証者・script-lint の証拠は存在せず、存在しえない —
   * それを要求するのは満たせない上限になる。検証の下限は完全性チェック自体がカバーする: 投稿される
   * ブロッカーはすべて、前のフルラウンドが検証した指摘を、元の id のまま再主張したものだからである。
   */
  stopReRule?: {
    dispositions: Array<{
      id: string;
      ruling: 'still-stands' | 'fixed' | 'superseded';
    }>;
  };
  /**
   * Where to look for the harness's records. Defaults to the environment the CLI
   * exported. A test seam only — production never passes it, and a model cannot:
   * `compose-review` reads its input as JSON, and this is not serialisable into
   * anything that would change where the transcripts are found on a real run.
   *
   * 日本語
   * ハーネスの記録を探す場所。既定は CLI がエクスポートした環境変数。テスト用の継ぎ目にすぎない —
   * 本番では渡さず、モデルも渡せない: `compose-review` は入力を JSON として読み、これは実際の実行で
   * トランスクリプトの場所を変えるような形に JSON シリアライズできない。
   */
  env?: NodeJS.ProcessEnv;
  /**
   * How the bilingual fallback reads the live PR body when the plan carries a
   * PR identity but no `prDescriptionHasHan` (a `plan-diff` plan, or one an
   * improvising orchestrator wired in place of `fetch-pr`'s report). A test
   * seam ONLY: production leaves it undefined and the CLI reads the PR with
   * `gh pr view`. The handler **strips it from the input JSON** before use (the
   * same way it strips `env`), so a model cannot supply one — not even a
   * non-function value that would throw past the default and drop the fold. It
   * can neither force nor suppress the Chinese fold, which is the whole point of
   * keeping the signal the CLI's own.
   *
   * 日本語
   * 計画が PR の識別子を持つが `prDescriptionHasHan` を持たない場合（`plan-diff` の計画、または即興の
   * オーケストレーターが `fetch-pr` のレポートの代わりに配線した計画）に、二言語フォールバックが実際の
   * PR 本文をどう読むか。テスト用の継ぎ目に限る: 本番では undefined のままで、CLI は `gh pr view` で PR を
   * 読む。ハンドラーは使用前にこれを入力 JSON から**取り除く**（`env` を取り除くのと同じ）ので、モデルは
   * これを与えられない — 既定値を飛ばして例外を投げ、中国語の折り込みを落とすような関数でない値さえも。
   * 中国語の折り込みを強制も抑制もできないこと、それこそが信号を CLI 自身のものにしておく理由である。
   */
  prBodyFetcher?: PrBodyFetcher;
  /** Step 1's lightweight `pr-context` fetch failed. （Step 1 の軽量な `pr-context` 取得が失敗した） */
  contextUnavailable?: boolean;
  // 【補足】presubmit.ts の事前検査結果。downgradeApprove / downgradeRequestChanges が true なら
  // イベントを一段階格下げし、downgradeReasons をその理由として本文に開示する。
  presubmit?: {
    downgradeApprove?: boolean;
    downgradeRequestChanges?: boolean;
    downgradeReasons?: string[];
  };
  /**
   * The drafted inline comments this review is posting — the ledger's own
   * input. A seam like `criticalsInline`, filled by the two CLI boundaries
   * from the same array they count, never by the model's state JSON (the
   * handler strips it, as it does `env` and `prBodyFetcher`).
   *
   * 日本語
   * このレビューが投稿する起草済みインラインコメント — 台帳自身の入力。`criticalsInline` と同様の継ぎ目で、
   * 2 つの CLI 境界が数えるのと同じ配列から埋め、モデルの状態 JSON からは決して埋めない（ハンドラーは
   * `env` や `prBodyFetcher` と同様にこれを取り除く）。
   */
  draftedComments?: Array<{ path?: unknown; line?: unknown; body?: unknown }>;
  /**
   * Model id for the footer, e.g. `qwen3.7-max`. The marker's anchor takes
   * the session-published identity instead when the CLI boundary injects one
   * (`composeReview`'s `runtimeModelId`); this field is its fallback for runs
   * no session published, and what the visible footer names either way.
   *
   * 日本語
   * フッター用のモデル ID。例: `qwen3.7-max`。CLI 境界がセッションの公開した識別子を注入した場合
   * （`composeReview` の `runtimeModelId`）、マーカーのアンカーはそちらを使う。このフィールドは、
   * どのセッションも公開しなかった実行のための代替であり、いずれにせよ見えるフッターが名指すもの。
   */
  modelId: string;
}

// 【補足】composeReview() の戻り値。event と body が GitHub に投稿される中身で、それ以外は
// 端末レポート・stderr・submit.ts の後処理（スレッド解決、コメントの除去など）に使われる付随情報。
export interface ComposeReviewResult {
  event: ReviewEvent;
  body: string;
  /** The table row before caps and downgrades — for the terminal report. （上限と格下げを適用する前の表の行 — 端末レポート用） */
  baseEvent: ReviewEvent;
  /** Which cap states applied (empty when none). （どの上限状態が適用されたか。無ければ空） */
  cappedBy: string[];
  /** True when a presubmit flag actually changed the event. （presubmit のフラグが実際にイベントを変えたとき true） */
  downgraded: boolean;
  /**
   * What the presubmit downgrade moved the event *from*, when it moved one.
   *
   * `baseEvent` cannot answer this: it is the row before caps AND downgrades, so a
   * `REQUEST_CHANGES` that a cap already softened to `COMMENT` before the downgrade
   * ran would look the same as one the downgrade itself moved. This names the
   * transition the downgrade made, so the terminal verdict can say a Request
   * changes — a review with confirmed Criticals — was downgraded, and not let it
   * read as "Comment, nothing blocking".
   *
   * 日本語
   * presubmit の格下げがイベントを動かしたとき、何から動かしたか。
   *
   * `baseEvent` ではこれに答えられない: それは上限と格下げ「両方」の前の行なので、格下げより前に上限が
   * すでに `COMMENT` に和らげた `REQUEST_CHANGES` は、格下げ自身が動かしたものと同じに見えてしまう。
   * これは格下げが行った遷移を名指すので、端末の判定は「Request changes — 確認済み Critical を持つ
   * レビュー — が格下げされた」と言え、「Comment、ブロックするものなし」と読まれずに済む。
   */
  downgradedFrom: 'Approve' | 'Request changes' | null;
  /**
   * The orchestrator-facing fix for each coverage/verification gap the body
   * discloses — printed to stderr by the command, never rendered into the body.
   * The body tells the PR author what the review cannot certify; this tells the
   * operator which command repairs it. Two registers, two channels.
   *
   * 日本語
   * 本文が開示するカバレッジ/検証の欠落それぞれについての、オーケストレーター向けの修正方法 —
   * コマンドが stderr に出力し、本文には決して描画しない。本文は PR 作者にレビューが何を認証できないかを
   * 伝え、これは運用者にどのコマンドで直せるかを伝える。2 つの語り口、2 つの経路。
   */
  remediation: string[];
  /**
   * The FIXes the coverage check withheld because the plan's wall would
   * refuse the build they name, each with the gate's arithmetic — and the
   * one repair that is named but never performed mid-round (selection
   * drift: re-planning moves the epoch the round's evidence is fenced on).
   * Printed to stderr as `NOTE:` lines beside the FIX lines, never rendered
   * into the body. A gap the body discloses with no FIX beside it is explained
   * here, not left to look like an oversight.
   *
   * 日本語
   * 計画の時間枠（wall）が、名指すビルドを拒否するためにカバレッジチェックが保留した FIX — それぞれ
   * ゲートの計算付き — と、名指しはするがラウンドの途中では決して実行しない唯一の修復（選択のずれ:
   * 再計画はラウンドの証拠が固定されているエポックを動かしてしまう）。stderr に FIX 行の横の `NOTE:` 行
   * として出力し、本文には描画しない。本文が開示する欠落のうち FIX が横に無いものは、見落としに
   * 見えないよう、ここで説明される。
   */
  waivedFixes: string[];
  /**
   * How many findings the convergence posture deferred — Suggestions, and
   * the Criticals the critical floor deferred by their axes (#10291) — the
   * count of `deferredSuggestions` entries that survived validation, plus
   * any CLI floor-enforced reroutes (below). On the verdict surface so
   * `verdictLine` can say a deferrals-only Approve deferred findings
   * rather than implying none existed: the low-signal sentence's premise
   * is "zero findings", and a deferral is a finding.
   *
   * 日本語
   * 収束姿勢が先送りした指摘の数 — Suggestion と、クリティカル下限が軸によって先送りした Critical
   * （#10291） — 検証を通った `deferredSuggestions` エントリの数に、CLI による下限強制の付け替え（下記）を
   * 足したもの。判定の面にあるのは、`verdictLine` が「先送りのみの Approve は指摘を先送りした」と言え、
   * 指摘が無かったかのように示さずに済むようにするため: low-signal の文の前提は「指摘ゼロ件」であり、
   * 先送りも指摘である。
   */
  deferredCount: number;
  /**
   * Indices (into the caller's drafted-comments array) of the drafted
   * comments the CLI moved into the deferral list under a resolved
   * `critical` posting floor — Suggestions, and Criticals whose claim line
   * carries the fails-closed/new-surface pair (#10291) — SKILL Step 6's
   * posture, enforced in code as
   * the backstop for the model-side resolution (`floorEnforcedReroute`).
   * The caller that owns the posting array (`submit`) removes exactly
   * these before the write; they are already counted in `deferredCount`,
   * rendered in the body's deferral list with a disclosure sentence, and
   * excluded from the ledger work list — the same semantics as a
   * model-side deferral. Empty when nothing was enforced. A posting
   * decision, never a cap: `cappedBy` is untouched and the anchor rides
   * iff the round is otherwise clean.
   *
   * 日本語
   * 解決済みの `critical` 投稿下限の下で、CLI が先送り一覧へ移した起草コメントの添字（呼び出し側の
   * 起草コメント配列への添字） — Suggestion と、クレーム行が fails-closed/new-surface の組を持つ Critical
   * （#10291） — SKILL Step 6 の姿勢を、モデル側の解決の安全網としてコードで強制したもの
   * （`floorEnforcedReroute`）。投稿配列を持つ呼び出し側（`submit`）は、書き込み前にちょうどこれらを
   * 取り除く。これらはすでに `deferredCount` に数えられ、本文の先送り一覧に開示文付きで描画され、
   * 台帳の作業リストからは除外される — モデル側の先送りと同じ意味論。何も強制されなければ空。
   * 投稿の判断であって上限ではない: `cappedBy` は変わらず、アンカーはラウンドがそれ以外の点で
   * クリーンな場合にのみ付く。
   */
  floorEnforced: number[];
  /**
   * The deferral entries the floor enforcement constructed for exactly
   * those comments — index-aligned with `floorEnforced` (entry k records
   * the comment at `floorEnforced[k]`). The retitled record is where a
   * rerouted Critical's carried id SURFACES: the title collapses the
   * whole marker-stripped body, so an id the claim line hid on a later
   * line leads the record. `submit`'s contradiction gate scans the
   * Critical entries against the `fixed` rulings — a rerouted blocker
   * still lands in the body's deferral list as a standing assertion, and
   * the closure mint reads its title as a re-post, so ruling its id
   * fixed in the same pass is the two-way ruling the gate refuses
   * (#9940 review, round 14).
   *
   * 日本語
   * 下限強制がちょうどそれらのコメントのために構築した先送りエントリ — `floorEnforced` と添字が揃って
   * いる（エントリ k は `floorEnforced[k]` のコメントを記録する）。付け替えた Critical が持ち回る id が
   * 「表に出る」のはこのタイトル変更済みの記録である: タイトルはマーカーを除去した本文全体を潰すので、
   * クレーム行が後ろの行に隠していた id が記録の先頭に来る。`submit` の矛盾ゲートは Critical のエントリを
   * `fixed` 裁定と突き合わせる — 付け替えたブロッカーは本文の先送り一覧に有効な主張として載り、
   * クローズ処理はそのタイトルを再投稿と読むので、同じパスでその id を fixed と裁定するのは、ゲートが
   * 拒否する二方向の裁定になる（#9940 のレビュー、ラウンド 14）。
   */
  floorEnforcedEntries: DeferredEntry[];
  /**
   * The same body rendered WITHOUT the inline-Suggestions opener clause —
   * present whenever the body carries that clause. `submit` posts this
   * one when the thread lifecycle diverts every inline Suggestion into
   * its original thread, so the body does not say "Suggestions are
   * inline" beside an empty comment set. Rendered here, by the same
   * budget ladder, rather than edited in `submit`: the clause's position
   * in the body is not fixed (budget notices and the blocking-findings
   * prefix precede it), and any text search for it — by phrase, by
   * paragraph, by fold anchor — found model text quoting the same words
   * (a duplicate note, a downgrade reason) or nothing at all once a cut
   * landed in the opener (#9940 review, audit). Live-only, like
   * `draftedIds`.
   *
   * 日本語
   * インライン Suggestion の導入節「抜き」で描画した同じ本文 — 本文がその節を持つときは常に存在する。
   * スレッドの扱いがすべてのインライン Suggestion を元のスレッドへ回すとき、`submit` はこちらを投稿する。
   * 空のコメント集合の横で本文が「Suggestion はインラインにある」と言わないようにするためである。
   * `submit` で編集するのではなく、同じ予算の段階処理（budget ladder）でここで描画する: 本文中での節の
   * 位置は固定ではなく（予算の通知やブロッキング指摘の接頭辞が前に来る）、それを探すあらゆるテキスト検索
   * — 句で、段落で、畳みのアンカーで — は、同じ語を引用したモデルのテキスト（重複の注記、格下げの理由）を
   * 見つけるか、切れ目が導入部に入ったときには何も見つけなかった（#9940 のレビュー、監査）。
   * `draftedIds` と同様、ライブ実行時のみ。
   */
  bodyWithoutInlineClause?: string;
  /**
   * How many findings this round posts as comments — the posting set after
   * floor enforcement, i.e. what `submit` sends to the PR, whether a
   * comment opens a new thread or (a carried re-report) lands as a reply
   * in its original one; the split between the two is decided at post
   * time by the thread lifecycle, and `submit`'s receipt reports it.
   * Convergence telemetry: it rides the ledger marker for the next round
   * to read, and the terminal report states it so the operator sees this
   * round's contribution to the PR's comment volume without counting
   * threads by hand. Decides nothing.
   *
   * 日本語
   * このラウンドがコメントとして投稿する指摘の数 — 下限強制後の投稿集合、つまり `submit` が PR に送るもの。
   * コメントが新しいスレッドを開くか、（持ち回った再報告として）元のスレッドへの返信になるかは問わない。
   * 両者の内訳は投稿時にスレッドの扱いが決め、`submit` の受領記録が報告する。収束のテレメトリ:
   * 次のラウンドが読めるよう台帳マーカーに載り、端末レポートにも記されるので、運用者はスレッドを手で
   * 数えなくても、このラウンドが PR のコメント量にどれだけ寄与したかが分かる。何も判断しない。
   */
  postedInline: number;
  /**
   * How many of `postedInline` this round reported for the FIRST time —
   * neither a re-post of a still-standing ledger entry nor an unmarked
   * draft. The number the convergence trend runs on, stamped into the marker
   * beside the total so the next round can compare like with like.
   *
   * 日本語
   * `postedInline` のうち、このラウンドが初めて報告したものの数 — 有効なままの台帳エントリの再投稿でも、
   * マーカー無しの起草でもないもの。収束傾向の計算に使う数で、次のラウンドが同種のもの同士を比較
   * できるよう、合計の横でマーカーに刻まれる。
   */
  postedFresh: number;
  /**
   * Step 6's `fixed` rulings, validated — the field decides nothing in the
   * verdict, but `submit` consumes exactly this list for its thread
   * lifecycle (reply `R<id> fixed by <by>` + resolve), so it rides the
   * result rather than being re-read from the raw state: one validation,
   * one list, and the two consumers can never disagree about its shape.
   *
   * 日本語
   * 検証済みの Step 6 の `fixed` 裁定 — このフィールドは判定では何も決めないが、`submit` はスレッドの扱い
   * （返信 `R<id> fixed by <by>` + 解決）にちょうどこのリストを使うので、生の状態から読み直すのではなく
   * 結果に載せる: 検証は一度、リストは一つ、2 つの利用側がその形について食い違うことはない。
   */
  fixedFindings: FixedFinding[];
  /**
   * The ledger id this round's marker records for each drafted comment —
   * index-aligned with the posting set AFTER floor enforcement (the set
   * the marker itself describes), undefined at unmarked slots. Present
   * only when a ledger marker rides the body: the ids exist to be
   * carried, and `submit` stamps each id-less draft with its minted id
   * before posting, so every posted thread root leads with the id the
   * thread lifecycle matches (#9940 review).
   *
   * 日本語
   * このラウンドのマーカーが各起草コメントについて記録する台帳 id — 下限強制「後」の投稿集合（マーカー
   * 自身が記述する集合）と添字が揃っており、マーカー無しの位置は undefined。台帳マーカーが本文に付く
   * 場合にのみ存在する: id は持ち回られるために存在し、`submit` は id の無い起草それぞれに発行した id を
   * 投稿前に刻むので、投稿されるスレッドのルートはすべて、スレッドの扱いが照合する id で始まる
   * （#9940 のレビュー）。
   */
  draftedIds?: Array<string | undefined>;
  /**
   * The ids this round's ledger MINTS fresh — never the carried ones.
   * Present only when a ledger marker rides the body, like `draftedIds`.
   * `submit`'s contradiction gate refuses a `fixed` ruling naming one:
   * a ruling retires a PREVIOUS round's entry, so naming an id the same
   * pass mints would resolve nothing on the PR while the pass opens the
   * id's thread as a standing defect (#9940 review).
   *
   * 日本語
   * このラウンドの台帳が新たに発行（MINT）する id — 持ち回られた id は含まない。`draftedIds` と同様、
   * 台帳マーカーが本文に付く場合にのみ存在する。`submit` の矛盾ゲートは、これを名指す `fixed` 裁定を
   * 拒否する: 裁定は「前の」ラウンドのエントリを退役させるものなので、同じパスで発行する id を名指すと、
   * PR 上では何も解決しないまま、そのパスがその id のスレッドを有効な欠陥として開いてしまう（#9940 のレビュー）。
   */
  mintedIds?: string[];
  /**
   * The convergence paragraph, when a signal fired — the SAME text the body
   * carries, returned so a terminal copy exists.
   *
   * The overflow ladder can shed this paragraph — last of its ranks, and
   * see the convergence block below for why last — and its notice tells the
   * author the trimmed sections "still hold — read them in the terminal
   * report". That was a false record while this text lived only inside the
   * body composer: unlike the deferral list (findings artifact) and the
   * not-reviewed disclosures (the model's own inputs), a diagnosis derived
   * from the side file has no other copy anywhere. Ranking it last does not
   * retire this copy — it makes it the one that matters, because the rounds
   * that reach trim rank 3 are the rounds that shed everything.
   *
   * 日本語
   * 信号が発火したときの収束の段落 — 本文が持つのと「同じ」テキストで、端末用の写しが存在するよう返す。
   *
   * あふれ時の段階処理はこの段落を落とすことがあり — 段階の最後で、なぜ最後かは下の収束ブロックを参照 —
   * その通知は作者に、切り詰めた節は「依然有効 — 端末レポートで読んでほしい」と伝える。このテキストが
   * 本文組み立て処理の中にしか無かった間、それは誤った記録だった: 先送り一覧（findings 成果物）や
   * 未レビューの開示（モデル自身の入力）と違い、サイドファイルから導出された診断には他のどこにも写しが
   * 無い。最後の段階に置いてもこの写しは不要にならない — むしろこれこそが重要になる。切り詰め段階 3 に
   * 達するラウンドは、すべてを落とすラウンドだからである。
   */
  convergence?: { en: string; zh: string };
  /**
   * The handling recommendations this round's diagnosis matched, as a closed
   * code set with the deterministic fact each was matched from.
   *
   * The machine-readable half of the observation, and the point of the whole
   * advisory: a caller applies ITS policy to these — stop the automatic
   * loop, hand to a human, open a follow-up issue — without parsing prose,
   * and without this module owning a threshold or a decision. Absent when no
   * signal fired, exactly like the paragraph.
   *
   * 日本語
   * このラウンドの診断が一致した対処の推奨事項。閉じたコード集合として、それぞれが一致した根拠となる
   * 決定的な事実と共に返す。
   *
   * 観察の機械可読な半分であり、この助言全体の要点: 呼び出し側は散文を解析することなく、また
   * このモジュールが閾値や判断を持つことなく、自分のポリシーをこれに適用する — 自動ループを止める、
   * 人間に渡す、フォローアップ issue を開く。信号が発火していなければ、段落と同様に存在しない。
   */
  recommendations?: Recommendation[];
  /**
   * The mechanism-health disclosure, when one fired — the SAME text the body
   * carries, returned so a terminal copy exists.
   *
   * The overflow ladder sheds this paragraph before every other, and its
   * notice tells the author the trimmed sections "still hold — read them in
   * the terminal report". That was a false record while this text lived only
   * inside the body composer, exactly as it was for the convergence
   * paragraph: a disclosure derived from the round's own caps has no other
   * copy anywhere unless the result carries one.
   *
   * 日本語
   * 仕組みの健全性（mechanism-health）の開示が発火したときのもの — 本文が持つのと「同じ」テキストで、
   * 端末用の写しが存在するよう返す。
   *
   * あふれ時の段階処理はこの段落を他のどれより先に落とし、その通知は作者に、切り詰めた節は「依然有効 —
   * 端末レポートで読んでほしい」と伝える。このテキストが本文組み立て処理の中にしか無かった間、それは
   * 収束の段落とまったく同じく誤った記録だった: ラウンド自身の上限から導出された開示は、結果が写しを
   * 持たない限り、他のどこにも写しが無い。
   */
  health?: { en: string; zh: string };
  /**
   * The previous round's `postedInline`, recovered from the side file when
   * it recorded one. Absent on round 1, on a recovery miss, and on any
   * predecessor that predates the field — none of which is "posted
   * nothing", which is why absence is distinct from zero here.
   *
   * 日本語
   * 前ラウンドの `postedInline`。サイドファイルがそれを記録していれば復元したもの。ラウンド 1、復元の失敗、
   * このフィールドより古い前ラウンドでは存在しない — そのどれも「何も投稿しなかった」ではないので、
   * ここでは欠落とゼロを区別する。
   */
  prevPostedInline?: number;
  /**
   * The persistently-critical convergence assessment (#9410), present only
   * when the carried telemetry shows the loop is in that shape: Criticals
   * stood in the previous round's work-list AND stand again this round, with
   * the two-round posting window present and not shrinking. Advisory only —
   * it never moves the event, never caps, never blocks; it surfaces the
   * `land-with-residual-risk` recommendation and a residual-risk inventory
   * scaffold for the maintainer's risk-acceptance decision. Absent whenever
   * the shape is not provable; every input degrades open, so absence is the
   * fail-safe reading, never a suppressed finding.
   *
   * Named for its exit rather than for `convergence` above, which is the
   * loop-settling OBSERVATION's rendered paragraph: two features share the
   * word, they can fire in the same round, and one field name over both
   * would have made the composed JSON — and every consumer keying on it —
   * unable to say which it was reading.
   *
   * 日本語
   * 持続的に critical な収束の評価（#9410）。持ち回ったテレメトリがループがその形であることを示す場合に
   * のみ存在する: Critical が前ラウンドの作業リストにあり、このラウンドでも再び有効で、2 ラウンド分の投稿
   * 窓が存在し縮小していない。助言のみ — イベントを動かさず、上限も課さず、ブロックもしない。
   * `land-with-residual-risk`（残留リスクを承知でマージ）の推奨と、メンテナーのリスク受容判断のための
   * 残留リスク一覧の雛形を表に出す。形が証明できない場合は常に存在しない。すべての入力はオープン側に
   * 劣化するので、欠落はフェイルセーフな読みであって、指摘を抑え込んだものではない。
   *
   * 上の `convergence`（ループの収束の「観察」を描画した段落）ではなく、出口にちなんで命名している:
   * 2 つの機能が同じ語を共有し、同じラウンドで両方発火しうるので、両者に一つのフィールド名を使うと、
   * 組み立てた JSON — とそれをキーにするすべての利用側 — がどちらを読んでいるのか言えなくなるからである。
   */
  residualRisk?: ConvergenceAssessment;
  /**
   * What the body budget had to give up to fit GitHub's limit, when it did.
   * On the result because `verdictLine` — printed to stderr, persisted in
   * the composed JSON, copied into the archived report — otherwise keeps
   * claiming the deferral list is "listed in the body" over a body that
   * lists none: the stronger form of the false record this module already
   * refuses for the line cap.
   *
   * 日本語
   * 本文の予算が GitHub の上限に収めるために、諦めざるを得なかったもの（諦めた場合）。結果に載せるのは、
   * `verdictLine` — stderr に出力され、組み立てた JSON に保存され、アーカイブされたレポートにコピーされる —
   * が、何も載せていない本文に対して先送り一覧が「本文に記載」と主張し続けてしまうのを防ぐため:
   * このモジュールが行数上限についてすでに拒否している誤った記録の、より強い形である。
   */
  bodyTrim: {
    /** Disclosure sections dropped whole, counted in the body. （丸ごと落とした開示セクションの数。本文中で数える） */
    sections: number;
    /** The deferral display was one of them. （先送り一覧の表示がその一つだった） */
    deferralList: boolean;
    /**
     * The bilingual fold was dropped — the first rung, and the only one that
     * costs no content: the English above it says the same thing.
     *
     * 日本語
     * 二言語の折り込み（中国語部分）を落とした — 最初の段階で、内容を一切失わない唯一の段階: その上の英語が同じことを言っているから。
     */
    fold: boolean;
    /** The un-trimmable remainder still overflowed and was cut. （切り詰められない残りがなおあふれ、切断された） */
    truncated: boolean;
  };
  /**
   * Set on an APPROVE composed from zero findings over a non-trivial source
   * diff (the plan's `srcDiffLines` above `LOW_SIGNAL_SRC_DIFF_LINES`).
   * Disclosure only — the event never moves on it: the coverage gate proves
   * the agents READ the diff, not that the review had discriminating power,
   * and a dogfooded weak-model run drafted nothing from its whole roster on a
   * diff where stronger same-condition runs found a verified blocker, then
   * printed a bare confident Approve. The verdict line names the shape.
   * `agents` is the plan's required roster — all on record at APPROVE, or
   * coverage would have capped — and `srcDiffLines` the plan's own count.
   *
   * 日本語
   * 自明でないソース差分（計画の `srcDiffLines` が `LOW_SIGNAL_SRC_DIFF_LINES` を超える）に対し、指摘ゼロ件
   * から APPROVE を組み立てたときに設定される。開示のみ — イベントはこれでは動かない: カバレッジゲートが
   * 証明するのはエージェントが差分を「読んだ」ことであって、レビューに識別力があったことではない。
   * 実際、ドッグフーディングでの弱いモデルの実行が、同条件のより強い実行なら検証済みブロッカーを見つけた
   * 差分に対し、ロスター全体から何も起草せず、そのまま自信満々の Approve を出力した。判定行はこの形を
   * 名指す。`agents` は計画が要求するロスター（APPROVE 時点で全員記録済み。でなければカバレッジが上限を
   * 課していた）、`srcDiffLines` は計画自身の数。
   */
  lowSignal: { agents: number; srcDiffLines: number } | null;
  /**
   * True when the machine-derived coverage evidence leaves doubt that the
   * whole diff was READ — a chunk with no receipt, an uncoverable chunk, an
   * idle/blind/never-opened agent, unreadable transcripts, a context fetch
   * that failed. Deliberately narrower than `cappedBy`: it says nothing about
   * how DEEPLY the diff was reviewed, only about whether it was reached.
   *
   * The incremental anchor is the one consumer (`ledgerMarkerFor`). Emitted in
   * the composed artifact too, because "why did this round not certify a
   * range?" was otherwise unanswerable from the artifact alone.
   *
   * Optional for readers, always written by this module: a composed artifact
   * from a build that predates the field has no answer, and a reader that
   * needs one must fail closed (treat absent as unproven) rather than read
   * `undefined` as "proven".
   *
   * 日本語
   * 機械的に導出したカバレッジの証拠から、差分全体が「読まれた」ことに疑いが残るとき true — 受領記録の
   * 無いチャンク、カバーできないチャンク、何もしなかった/見えていなかった/一度も開かなかったエージェント、
   * 読めないトランスクリプト、失敗したコンテキスト取得。意図的に `cappedBy` より狭い: 差分がどれだけ
   * 「深く」レビューされたかではなく、到達されたかどうかだけを言う。
   *
   * 増分アンカーが唯一の利用側（`ledgerMarkerFor`）。組み立てた成果物にも出力する。そうしないと
   * 「なぜこのラウンドは範囲を認証しなかったのか？」に成果物だけからは答えられなかったからである。
   *
   * 読み手にとってはオプションだが、このモジュールは常に書く: このフィールドより古いビルドが組み立てた
   * 成果物には答えが無く、答えが必要な読み手は `undefined` を「証明済み」と読むのではなく、
   * フェイルクローズ（欠落を未証明として扱う）しなければならない。
   */
  scopeUnproven?: boolean;
  /**
   * True when every `unreviewedDimensions` entry is a DEPTH claim: it names
   * the one dimension that reads no diff (build-and-test), or it is the
   * machine's own relayed budget/round-cap stop entry — exact minted text,
   * and only while the stop marker exists (`isRelayedStopEntry`). Vacuously
   * true when there are no entries.
   *
   * The anchor reads this beside `scopeUnproven`: a dimension nobody could
   * run and a truncated audit over receipt-proven lines say nothing about
   * WHICH lines were read, but a whiffed lens says exactly that, and only
   * the orchestrator's prose ever reports it.
   *
   * 日本語
   * すべての `unreviewedDimensions` エントリが「深さ（DEPTH）」についての主張であるとき true: 差分を読まない
   * 唯一の観点（build-and-test）を名指すか、機械自身が中継した予算/ラウンド上限の停止エントリ（発行された
   * テキストそのもので、停止マーカーが存在する間だけ。`isRelayedStopEntry`）である場合。エントリが無ければ
   * 空虚に（vacuously）true。
   *
   * アンカーはこれを `scopeUnproven` の横で読む: 誰も実行できなかった観点や、受領記録で証明された行に対する
   * 打ち切られた監査は、「どの」行が読まれたかについて何も言わないが、失敗したレンズ（観点）はまさにそれを
   * 言っており、それを報告するのはオーケストレーターの散文だけだからである。
   */
  dimensionGapsAreDepthOnly?: boolean;
  /**
   * Set when a PR has taken enough rounds AND grown enough since the review
   * first measured it that the shape of the change, not the current patch, is
   * the open question. Disclosure only — the event never moves on it, exactly
   * as `lowSignal` above.
   *
   * It exists because every finding this review emits is anchored to a
   * `file:line` inside the current diff, so the review can say where an
   * approach leaks but never that a different approach would retire all of the
   * leaks at once. Measured: one change took three attempts across two PRs and
   * 74 individually-correct findings, growing 4x, before the mechanism itself
   * was replaced and every finding went away with it.
   *
   * Never fires on APPROVE: an approve IS convergence, and telling a
   * converging PR to reconsider itself is the loudest possible false positive.
   * `nonConverged` reports only THIS round's reverse-audit round-cap stop, as
   * corroborating text — there is no cross-round tally of it, and the sentence
   * does not claim one.
   *
   * 日本語
   * PR が十分なラウンド数を重ね、かつレビューが最初に測ったときから十分に大きくなり、問われているのが
   * 現在のパッチではなく変更の形そのものになったときに設定される。開示のみ — 上の `lowSignal` と同様、
   * イベントはこれでは動かない。
   *
   * これが存在するのは、このレビューが出す指摘はすべて現在の差分内の `file:line` にアンカーされるので、
   * レビューはアプローチのどこから漏れているかは言えても、別のアプローチならすべての漏れを一度に
   * 解消できるとは決して言えないからである。実測: ある変更は 2 つの PR にまたがって 3 回試み、個々には
   * 正しい 74 件の指摘を受け、4 倍に膨らんだ末に、仕組み自体が置き換えられ、すべての指摘が一緒に消えた。
   *
   * APPROVE では決して発火しない: approve こそが収束であり、収束しつつある PR に自身を見直せと言うのは
   * 最もうるさい誤検知である。`nonConverged` は「このラウンドの」リバース監査のラウンド上限停止だけを
   * 裏付けのテキストとして報告する — ラウンドをまたいだ集計は無く、文もそれを主張しない。
   */
  approachSignal: {
    round: number;
    src0: number;
    srcDiffLines: number;
    growth: number;
    nonConverged: boolean;
  } | null;
}

/**
 * A dimension head reduced to its comparable core: lowercased, `&` read as
 * `and`, hyphen/space runs collapsed to one hyphen, and the label dressing
 * (`the …`, `… check`, `… verification`) stripped — so the orchestrator's
 * prose variants (`build-and-test`, `build & test`, `the build-and-test
 * check`) all reduce to the same core as the brief's `publicLabel`.
 *
 * 日本語
 * 観点（dimension）の見出しを比較可能な核に縮めたもの: 小文字化、`&` を `and` と読み、ハイフン/空白の
 * 連続を 1 つのハイフンにまとめ、ラベルの飾り（`the …`、`… check`、`… verification`）を除去する —
 * これでオーケストレーターの散文の揺れ（`build-and-test`、`build & test`、`the build-and-test check`）が
 * すべて、ブリーフの `publicLabel` と同じ核に縮む。
 */
function canonicalDimensionHead(s: string): string {
  return (
    s
      .toLowerCase()
      // Spaced, not bare: a tight ampersand (`build&test`) must gain its
      // separators BEFORE the hyphen collapse, or it canonicalises to
      // `buildandtest` while the derived set holds `build-and-test` — the
      // replaced regex accepted the tight form via `[-\s]?`.
      //
      // 日本語
      // 前後に空白を付けて置換する: 詰めて書いたアンパサンド（`build&test`）はハイフンへのまとめより「前」に
      // 区切りを得なければならない。さもないと `buildandtest` に正規化され、導出された集合が持つ
      // `build-and-test` と一致しない — 置き換え前の正規表現は `[-\s]?` で詰めた形も受け付けていた。
      .replace(/&/g, ' and ')
      .replace(/[-\s]+/g, '-')
      .replace(/^the-/, '')
      .replace(/-(?:check|verification)$/, '')
  );
}

/** The fully separator-less spelling — the loosest form the old regex took. （区切りを完全に除いた綴り — 古い正規表現が受け付けていた最も緩い形） */
function squashedDimensionHead(s: string): string {
  return canonicalDimensionHead(s).replace(/-/g, '');
}

/**
 * The exempt heads, DERIVED from the briefs rather than restated: every role
 * whose brief sets `readsDiff: false`, by its `publicLabel`. A hardcoded
 * head list drifted from the machine source of truth it documented — a
 * label rename (or a second non-diff role) would silently stop or fail to
 * extend the exemption, and every budget-stopped round on a large repo
 * would withhold the incremental anchor again: the full-diff re-review loop
 * this exemption exists to kill, back by way of a string.
 *
 * 日本語
 * 免除される見出し。書き直すのではなくブリーフから「導出」する: ブリーフが `readsDiff: false` を設定して
 * いるすべての役割を、その `publicLabel` で。ハードコードした見出しリストは、それが説明していた機械側の
 * 唯一の正からずれていった — ラベル名の変更（あるいは差分を読まない 2 つ目の役割）があると免除が黙って
 * 止まるか広がらず、大きなリポジトリで予算停止したすべてのラウンドが再び増分アンカーを保留してしまう:
 * この免除が潰すために存在する「差分全体の再レビューのループ」が、文字列経由で復活するのである。
 * 【補足】BRIEFS は lib/agent-briefs.ts で定義された各レビュー観点エージェントの定義。
 */
const NON_DIFF_DIMENSION_HEADS: ReadonlySet<string> = new Set(
  Object.values(BRIEFS)
    .filter((b) => !b.readsDiff)
    .map((b) => canonicalDimensionHead(b.publicLabel)),
);
// 上の集合の区切りを除いた双子。区切りの無い散文の綴り（`buildandtest`、`build andtest`）のためのもの。
// 置き換え前の正規表現はオプションの区切りによってこれらを受け付けていた — 拒否すると、稀な揺れに対して
// アンカー保留のコスト（安全だが高くつく方向）が再び発生した。
/** Squashed twins of the set above, for the separator-less prose spellings
 *  (`buildandtest`, `build andtest`) the replaced regex accepted via its
 *  optional separators — refusing them re-opened the anchor-withholding
 *  cost on a rare variant, in the safe but expensive direction. */
const NON_DIFF_DIMENSION_HEADS_SQUASHED: ReadonlySet<string> = new Set(
  [...NON_DIFF_DIMENSION_HEADS].map((h) => h.replace(/-/g, '')),
);

/**
 * Does this `unreviewedDimensions` entry name a dimension that reads no diff?
 *
 * Entries are prose the orchestrator writes, in the shape the skill documents:
 * a dimension name, optionally followed by its own reason after an em-dash
 * (`build-and-test — the integration suite never ran`). Only the head is
 * matched, and only against dimensions whose brief sets `readsDiff: false`
 * (English labels only — the entries are the orchestrator's English prose;
 * `publicLabelZh` is a rendering concern).
 *
 * 日本語
 * この `unreviewedDimensions` エントリは、差分を読まない観点を名指しているか？
 *
 * エントリはオーケストレーターが書く散文で、スキルが文書化している形をとる: 観点の名前、続けて
 * オプションで em ダッシュの後に自前の理由（`build-and-test — the integration suite never ran`）。
 * 照合するのは見出しだけで、ブリーフが `readsDiff: false` を設定している観点とだけ照合する
 * （英語のラベルのみ — エントリはオーケストレーターの英語の散文。`publicLabelZh` は描画側の関心事）。
 */
export function isNonDiffDimensionGap(entry: string): boolean {
  const head = entry.split(/[—–-]{1,2}\s/)[0].trim();
  return (
    NON_DIFF_DIMENSION_HEADS.has(canonicalDimensionHead(head)) ||
    NON_DIFF_DIMENSION_HEADS_SQUASHED.has(squashedDimensionHead(head))
  );
}

/**
 * The Step 5 tag, exactly as the loop's merge writes and removes it: an
 * entry not yet through verification carries it, a confirmed verdict removes
 * it, and a tag that survives to compose time is an entry no verifier ever
 * ruled on. Whitespace-tolerant only — the tag is prose the orchestrator
 * copies, and a re-wrap must not hide it.
 *
 * 日本語
 * Step 5 のタグ。ループのマージ処理が書き込み・除去するのとまったく同じ形: 検証を通っていない
 * エントリはこれを持ち、確認済みの判定がこれを除去する。compose の時点まで残ったタグは、どの検証者も
 * 裁定しなかったエントリを意味する。空白の揺れだけは許容する — タグはオーケストレーターがコピーする
 * 散文であり、折り返し直しで隠れてはならない。
 */
const UNVERIFIED_FINDING_TAG_RE = /—\s*\[unverified\]/gi;

// 【補足】行頭に Critical の接頭辞（CRITICAL_PREFIX）が無ければ付ける。
function withMarker(line: string): string {
  return line.startsWith(CRITICAL_PREFIX) ? line : `${CRITICAL_PREFIX} ${line}`;
}

/** The plan's PR identity, when it names one — the base for comment anchors. （計画が PR を名指している場合の PR 識別子 — コメントアンカーの基点） */
interface PrIdentity {
  ownerRepo: string;
  prNumber: string;
  /** The host fetch-pr recorded for a non-default instance, else null. （既定以外の GitHub インスタンスの場合に fetch-pr が記録したホスト。それ以外は null） */
  host: string | null;
}

/**
 * The one rule for "this parsed plan names a PR" — the bilingual recovery
 * and the comment anchors both read it, so a hardening of plan-identity
 * validation lands once, not twice in this file.
 *
 * 日本語
 * 「このパース済み計画は PR を名指している」の唯一の規則 — 二言語の回復とコメントアンカーの両方が
 * これを読むので、計画の識別子検証を強化するときは、このファイル内で 2 か所ではなく 1 か所で済む。
 */
function planPrIdentity(plan: unknown): PrIdentity | null {
  if (typeof plan !== 'object' || plan === null) return null;
  const p = plan as {
    ownerRepo?: unknown;
    prNumber?: unknown;
    host?: unknown;
  };
  const ownerRepo =
    typeof p.ownerRepo === 'string' && isOwnerRepo(p.ownerRepo)
      ? p.ownerRepo
      : null;
  const prNumber = isPositivePrNumber(p.prNumber) ? String(p.prNumber) : null;
  // The plan is a file on disk; hold a recorded host to the same standard
  // the rest of this surface applies (HOSTNAME_RE in setGhHost) before it
  // rides into a posted anchor URL.
  //
  // 日本語
  // 計画はディスク上のファイルである。記録されたホストが投稿されるアンカー URL に乗る前に、この面の
  // 他の箇所が適用するのと同じ基準（setGhHost の HOSTNAME_RE）を課す。
  const host =
    typeof p.host === 'string' && HOSTNAME_RE.test(p.host) ? p.host : null;
  return ownerRepo && prNumber ? { ownerRepo, prNumber, host } : null;
}

// 【補足】計画ファイルを読んで planPrIdentity() に渡す薄いラッパー。読み取り・パース失敗は null。
function prIdentityFromPlan(planPath: string | undefined): PrIdentity | null {
  if (!planPath) return null;
  try {
    return planPrIdentity(JSON.parse(readFileSync(planPath, 'utf8')));
  } catch {
    return null;
  }
}

/**
 * `comment 3733696855` in a model-written unresolved entry is a bare number
 * the PR page cannot navigate; with the plan's PR identity it becomes the
 * anchor GitHub already serves — review-thread comments under
 * `#discussion_r`, issue-level ones under `#issuecomment`. An entry that
 * already carries a markdown link is left alone: the model linked it itself,
 * and rewriting inside its link text would corrupt it.
 *
 * 日本語
 * モデルが書いた未解決エントリ中の `comment 3733696855` は、PR ページ上で辿れないただの数字である。
 * 計画の PR 識別子があれば、それを GitHub がすでに提供しているアンカーにできる — レビュースレッドの
 * コメントは `#discussion_r`、issue レベルのコメントは `#issuecomment`。すでに Markdown リンクを持つ
 * エントリには手を付けない: モデル自身がリンクしたのであり、リンクテキスト内を書き換えると壊れるからである。
 */
function linkifyCommentRefs(text: string, pr: PrIdentity | null): string {
  if (!pr || text.includes('](')) return text;
  // The anchor must point at the instance the PR lives on: the host the
  // plan recorded, else this run's routed host, else an operator-exported
  // GH_HOST — the same effective-host resolution `submit` posts through.
  // Defaulting to github.com 404s a GHE review's anchors, or lands them on
  // a same-named public repo's different PR. The spelling normalisation
  // rides the shared PR-page helper (its doc names the variants) — the
  // same spelling the reader's composeUrl prints, so one run cannot emit
  // two textual spellings of this PR page, and the github.com comparison
  // below sees the folded form.
  //
  // 日本語
  // アンカーは PR が存在するインスタンスを指さなければならない: 計画が記録したホスト、なければこの実行で
  // ルーティングされたホスト、なければ運用者がエクスポートした GH_HOST — `submit` が投稿に使うのと同じ
  // 実効ホストの解決。github.com を既定にすると、GHE（GitHub Enterprise）のレビューのアンカーが 404 に
  // なるか、同名の公開リポジトリの別の PR に飛んでしまう。綴りの正規化は共有の PR ページ用ヘルパーに
  // 任せる（その doc が揺れを列挙している） — 読み手の composeUrl が出力するのと同じ綴りなので、一つの
  // 実行がこの PR ページを 2 通りの綴りで出すことはなく、下の github.com との比較も畳まれた形を見る。
  const host = normalizeGhHostForUrl(
    resolveGhHost(pr.host ?? getGhHost()) ?? 'github.com',
  );
  const base = `https://${host}/${pr.ownerRepo}/pull/${pr.prNumber}`;
  // github.com's comment ids run long, so a short number after "comment"
  // reads likelier as an ordinal; a GHE instance's id space is its own and
  // often short, and the floor would leave the feature inert there.
  // Case-insensitive: the pipeline's own label is capitalized
  // (`**Issue-level comment**` in pr-context), and an entry echoing that
  // casing must still anchor under #issuecomment, not #discussion_r.
  //
  // 日本語
  // github.com のコメント id は長いので、"comment" の後の短い数字は序数である可能性の方が高い。GHE
  // インスタンスの id 空間は独自で短いことが多く、桁数の下限があるとそこでは機能が働かなくなる。
  // 大文字小文字を区別しない: パイプライン自身のラベルは大文字始まり（pr-context の
  // `**Issue-level comment**`）で、その大文字表記を真似たエントリも #discussion_r ではなく
  // #issuecomment にアンカーしなければならない。
  const commentRef =
    host === 'github.com'
      ? /\b(issue-level )?comment (\d{6,})\b/gi
      : /\b(issue-level )?comment (\d+)\b/gi;
  // The anchor family is decided per ENTRY, not per match: issue-comment
  // ids and review-comment ids are separate id spaces, and an issue-level
  // entry that echoes pr-context's own header shape (`**Issue-level
  // comment** — … (comment 5199834809)`) carries its id apart from the
  // phrase — routed by adjacency alone, that id anchors under
  // #discussion_r, a link that can never resolve.
  //
  // 日本語
  // アンカーの種類は一致ごとではなく「エントリ」ごとに決める: issue コメントの id とレビューコメントの id は
  // 別々の id 空間であり、pr-context 自身の見出しの形（`**Issue-level comment** — … (comment 5199834809)`）を
  // 真似た issue レベルのエントリは、id をその語句から離れた場所に持つ — 隣接だけでルーティングすると、
  // その id は #discussion_r にアンカーされ、決して解決しないリンクになる。
  const issueLevelEntry = /\bissue(?:-level)?\s+comment\b/i.test(text);
  return text.replace(
    commentRef,
    (_m, issueLevel: string | undefined, id: string) =>
      issueLevel || issueLevelEntry
        ? `[${issueLevel ?? ''}comment ${id}](${base}#issuecomment-${id})`
        : `[comment ${id}](${base}#discussion_r${id})`,
  );
}

/**
 * A model-written entry flattened to one renderable list line, its `comment
 * <id>` refs linked to the PR's anchors. Entries render as one-line list
 * items: an unindented newline ends a list item (CommonMark), so an entry
 * spanning lines would leak its continuation out of the list. Comment
 * grammar goes inert too — a quoted `<!-- qwen-review-… -->` literal would
 * otherwise forge a second marker occurrence in the raw body the pipeline's
 * own readers scan (md-field.ts documents the shipped ledger-marker case).
 * Both callers already neutralized upstream through `quotedProse` (the
 * strip is idempotent); this copy is the list line's OWN guarantee, so a
 * caller that skips the upstream order cannot re-open the forgery.
 *
 * 日本語
 * モデルが書いたエントリを、描画可能な 1 行のリスト行に平らにし、`comment <id>` 参照を PR のアンカーに
 * リンクしたもの。エントリは 1 行のリスト項目として描画する: インデントされていない改行はリスト項目を
 * 終わらせる（CommonMark）ので、複数行にわたるエントリは続きがリストの外へ漏れてしまう。コメント構文も
 * 無効化する — さもないと引用された `<!-- qwen-review-… -->` リテラルが、パイプライン自身の読み手が走査する
 * 生の本文に 2 つ目のマーカー出現を偽造してしまう（md-field.ts が、出荷された台帳マーカーの事例を記録
 * している）。両方の呼び出し元は上流ですでに `quotedProse` を通して無効化している（除去は冪等）。この写しは
 * リスト行自身の保証であり、上流の順序を飛ばす呼び出し元が偽造の穴を再び開けることはできない。
 */
function asListLine(text: string, pr: PrIdentity | null): string {
  return linkifyCommentRefs(collapseToLine(stripCommentGrammar(text)), pr);
}

/**
 * A model-written entry on its way to a verbatim body exit — the ONE order
 * its two sanitations compose in, stated once for the three exits
 * (bodyCriticals, cannot-tell, duplicates) and the ledger title.
 *
 * Comment grammar goes inert BEFORE the attribution strips run. Those
 * strips match on the DISPLAYED projection, which drops an HTML comment
 * whole, so a forged footer wrapped as `<!-- _— … via Qwen Code /review
 * … -->` is invisible to every one of them — and neutralizing the grammar
 * AFTER the chain materialized exactly that footer as visible text in the
 * attribution-off post that exists to carry none (pre-neutralization the
 * wrapper rendered as nothing). Neutralized first, the footer is ordinary
 * text the chain strips like any other.
 *
 * The one exception runs ahead of the neutralization: the marker-LINE strip
 * is the single strip in the chain that acts on comment grammar itself (a
 * transcribed posted comment carries its trailing `<!-- qwen-review … -->`
 * on its own line), and once the grammar is inert it can never fire —
 * the line would post as visible words instead of dropping as it always
 * has. Attribution on keeps entries as written, that mode's contract.
 *
 * Both modes end on the trailing strip, the shape `submit`'s post transform
 * already uses: ingest ran it before the grammar went inert, and only this
 * pass sees a footer that rode in wrapped.
 *
 * The pass repeats until nothing changes, because each half can re-form
 * what the other just removed — a single ordered pass closes neither
 * direction. The strips SPLICE: cutting two footer spans out of `x <!-‹span›-
 * qwen-review-deferred --‹span›> y` joins `<!-` to `- … --` to `>` and
 * posts a live `<!-- qwen-review-deferred -->` (or a forged ledger opener)
 * the grammar strip never saw, because no delimiter existed when it ran.
 * And neutralization JOINS: `via Qwen<!-‹span›-Code /review` strips to
 * `Qwen<!--Code`, which neutralizes to the footer phrase `via Qwen Code
 * /review` the chain has already finished looking for — so a trailing
 * grammar strip alone (the obvious patch) trades the forged marker for a
 * forged footer. Every strip in the chain deletes or leaves its input
 * alone, none lengthens, so the loop ends within the entry's length; and
 * at the fixpoint every step is the identity on its input (a changing
 * step strictly shortens), so the result carries no comment grammar, no
 * marker line, no footer span and no trailing footer at once — the
 * closure a caller can rely on without knowing which strip ran last.
 *
 * 日本語
 * モデルが書いたエントリが、そのまま本文に出る出口へ向かう途中の処理 — 2 つの無害化（sanitation）を
 * 合成する「唯一の」順序で、3 つの出口（bodyCriticals、cannot-tell、duplicates）と台帳のタイトルに
 * ついて一度だけ記述する。
 *
 * コメント構文は、帰属（attribution）の除去が走る「前に」無効化する。それらの除去は「表示上の」射影で
 * 照合し、そこでは HTML コメントは丸ごと消えるので、`<!-- _— … via Qwen Code /review … -->` として包まれた
 * 偽造フッターはどの除去からも見えない — そして連鎖の「後で」構文を無効化すると、まさにそのフッターを、
 * 帰属を一切載せないために存在する帰属オフの投稿に、見えるテキストとして具現化してしまった
 * （無効化前は包みが何も描画しなかった）。先に無効化すれば、フッターは連鎖が他と同様に除去する普通のテキストになる。
 *
 * 唯一の例外は無効化より前に走る: マーカー「行」の除去は、連鎖の中でコメント構文自体に作用する唯一の
 * 除去であり（書き写された投稿済みコメントは末尾の `<!-- qwen-review … -->` を独立した行に持つ）、構文が
 * 無効化された後では決して発火できない — その行は、これまでどおり落ちるのではなく見える語として投稿されて
 * しまう。帰属オンではエントリを書かれたまま保つ。それがそのモードの約束である。
 *
 * 両モードとも末尾の除去で終わる。これは `submit` の投稿変換がすでに使っている形: 取り込み時は構文が
 * 無効化される前にそれを実行しており、包まれて入ってきたフッターを見るのはこのパスだけだからである。
 *
 * このパスは何も変わらなくなるまで繰り返す。各半分が、もう片方が取り除いたばかりのものを再形成しうる
 * ためで、順序付きの 1 回のパスではどちらの方向も閉じない。除去は「継ぎ合わせる（SPLICE）」:
 * `x <!-‹span›- qwen-review-deferred --‹span›> y` から 2 つのフッター範囲を切り取ると、`<!-` と `- … --` と `>`
 * がつながり、構文の除去が一度も見ていない生きた `<!-- qwen-review-deferred -->`（あるいは偽造された
 * 台帳の開始）が投稿される。除去が走った時点では区切りが存在しなかったからである。そして無効化は
 * 「つなげる（JOIN）」: `via Qwen<!-‹span›-Code /review` は除去で `Qwen<!--Code` になり、それが無効化されて
 * フッターの語句 `via Qwen Code /review` になる — 連鎖はすでにそれを探し終えている。だから末尾に構文の
 * 除去を足すだけ（安易な修正）では、偽造マーカーを偽造フッターと交換するだけである。連鎖中のどの除去も
 * 入力を削るか、そのままにするかのどちらかで、長くするものは無いので、ループはエントリの長さ以内で
 * 終わる。不動点（fixpoint）では各ステップが入力に対して恒等写像になる（変化するステップは厳密に短くする）
 * ので、結果はコメント構文・マーカー行・フッター範囲・末尾フッターのどれも同時に持たない — どの除去が
 * 最後に走ったかを知らなくても呼び出し側が頼れる閉包（closure）である。
 * 【補足】`for (;;)` は無限ループで、next === current（変化なし＝不動点）になったときに return で抜ける。
 */
function quotedProse(text: string, attribution: boolean): string {
  let current = text;
  for (;;) {
    const inert = stripCommentGrammar(
      attribution ? current : stripCommentMarkerLines(current),
    );
    const next = stripReviewFooter(
      attribution ? inert : stripForUnattributedPost(inert),
    );
    if (next === current) return current;
    current = next;
  }
}

/**
 * Whether an entry would post as nothing from a verbatim body exit — the
 * gate `ingestBodyCriticals` and the cannot-tell ingest share, stated once
 * so the two cannot drift from each other or from the render legs.
 *
 * Two projections, both refused: the entry as written through the
 * attribution-off strip chain (a marker-only or comment-only draft is
 * invisible scaffolding whatever the exit later makes of it — the shape
 * `submit`'s gate refuses), and the entry through the exit's own closure,
 * `quotedProse`. The second is not implied by the first: the closure
 * neutralizes comment grammar and re-runs the chain on what that exposes,
 * so an entry held up only by a footer that comment grammar had split —
 * `_— m via Qwen<!-‹span›-Code /review_` — projects as visible prose
 * as written yet strips to nothing at the exit, and would post as an
 * empty body Critical that still counts toward REQUEST_CHANGES.
 *
 * 日本語
 * エントリが、そのまま本文に出る出口から「何も無い」ものとして投稿されるかどうか —
 * `ingestBodyCriticals` と cannot-tell の取り込みが共有するゲートで、両者が互いにも描画側とも
 * ずれないよう一度だけ記述する。
 *
 * 2 つの射影の両方で拒否する: 書かれたままのエントリを帰属オフの除去連鎖に通したもの（マーカーだけ・
 * コメントだけの起草は、出口が後で何をしようと見えない足場にすぎない — `submit` のゲートが拒否する形）と、
 * 出口自身の閉包 `quotedProse` に通したもの。後者は前者からは導かれない: 閉包はコメント構文を無効化し、
 * それで露出したものに対して連鎖を再実行するので、コメント構文で分割されたフッター
 * （`_— m via Qwen<!-‹span›-Code /review_`）だけで成り立っているエントリは、書かれたままでは見える散文として
 * 射影されるのに出口では何も無くなるまで除去され、REQUEST_CHANGES には数えられる空の本文 Critical として
 * 投稿されてしまう。
 */
function rendersAsNothingAtExit(entry: string): boolean {
  return (
    rendersAsNothing(stripReviewFooter(stripForUnattributedPost(entry))) ||
    rendersAsNothing(quotedProse(entry, false))
  );
}

/**
 * The unresolved-existing-Critical block, as a Markdown list instead of a
 * space-joined paragraph: #8388's posted body ran 31 of these together in
 * one unreadable wall. Entries sharing the exact reason after their first
 * ` — ` collapse into one marked group that states the reason once and
 * lists the subjects — the same repetition-killing move the not-reviewed
 * sentences already make. Nothing is dropped: every subject and every
 * distinct reason still renders, because erasing one is how a review
 * approves the very thing it is asking about. The Chinese half carries a
 * count and a pointer instead of duplicating the untranslatable English
 * list — on #8388 that duplication alone doubled the body.
 *
 * 日本語
 * 未解決の既存 Critical のブロック。空白区切りの段落ではなく Markdown のリストにする: #8388 で投稿された
 * 本文は、これを 31 件つなげて読めない壁にしてしまった。最初の ` — ` の後の理由がまったく同じエントリは、
 * 理由を一度だけ述べて対象を列挙する一つの印付きグループにまとめる — 未レビューの文がすでに行っている、
 * 繰り返しを消すのと同じ手法。何も落とさない: すべての対象と、異なる理由はすべて引き続き描画される。
 * 一つを消すことこそ、レビューが自分で問うているものそのものを承認してしまう経路だからである。中国語の
 * 半分は、翻訳できない英語のリストを複製する代わりに件数と参照先を持つ — #8388 ではその複製だけで本文が倍になった。
 */
function formatCannotTell(
  cannotTell: string[],
  pr: PrIdentity | null,
  attribution: boolean,
): Bi {
  const parsed = cannotTell.map((raw) => {
    // Entries arrive collapsed (one list item each); an unattributed entry
    // goes through the full fixpoint sanitation — the entry is quoted into
    // a body that carries no canonical footer, so a surviving footer or
    // marker in any position would be the post's only attribution — with
    // its comment grammar inert FIRST (`quotedProse` says why the order is
    // load-bearing). The marker check goes through `severityOf` (trims
    // first — a leading space used to leak the marker past this strip into
    // the posted body), and the strip is iterative — a looping model drafts
    // stacked markers and a single slice posts the second one.
    //
    // 日本語
    // エントリは潰された状態（各 1 リスト項目）で届く。帰属なしのエントリは不動点まで繰り返す完全な無害化を
    // 通す — エントリは正規のフッターを持たない本文に引用されるので、どこかに残ったフッターやマーカーが
    // 投稿の唯一の帰属になってしまう — コメント構文はその「前に」無効化する（順序が重要な理由は
    // `quotedProse` に書いてある）。マーカーの検査は `severityOf` を通す（先にトリムする — 先頭の空白のせいで
    // マーカーがこの除去をすり抜けて投稿本文に漏れていた）。除去は反復的 — ループするモデルはマーカーを
    // 重ねて起草し、1 回切り取るだけでは 2 つ目が投稿される。
    const source = quotedProse(raw, attribution);
    const unmarked =
      severityOf({ body: source }) === null
        ? source
        : stripSeverityPrefix(source).trim();
    const line = asListLine(boundDeferredLine(unmarked), pr);
    // A dangling ` — ` with nothing after it is reasonless — an empty-string
    // reason would become a group key and render `2 entries — :`. The bound
    // strands the separator the same way when a cut lands right after it.
    //
    // 日本語
    // 後に何も無いぶら下がった ` — ` は理由なしである — 空文字列の理由はグループのキーになり
    // `2 entries — :` と描画されてしまう。上限による切断も、切れ目が区切りの直後に来れば同じように区切りを取り残す。
    const subject = line.replace(/ —\s*…$/, '…').replace(/ —$/, '');
    const idx = subject.indexOf(' — ');
    // `|| null`: reasonless entries never spawn the empty group key. （`|| null`: 理由なしのエントリが空のグループキーを生むことはない）
    return idx === -1
      ? { head: subject, reason: null }
      : {
          head: subject.slice(0, idx),
          reason: subject.slice(idx + 3).trim() || null,
        };
  });
  // Grouped on the exact reason text, in first-appearance order. A reasonless
  // entry stays its own item — there is nothing to share.
  //
  // 日本語
  // 理由のテキストの完全一致でグループ化し、初出順に並べる。理由なしのエントリは単独の項目のまま
  // — 共有するものが無いから。
  interface Group {
    reason: string | null;
    heads: string[];
  }
  const groups: Group[] = [];
  const byReason = new Map<string, Group>();
  for (const p of parsed) {
    const existing = p.reason === null ? undefined : byReason.get(p.reason);
    if (existing) {
      existing.heads.push(p.head);
      continue;
    }
    const group: Group = { reason: p.reason, heads: [p.head] };
    groups.push(group);
    if (p.reason !== null) byReason.set(p.reason, group);
  }
  const lines: string[] = [];
  // The marker is the attributed template's severity signal; an unattributed
  // post lists the unresolved entries without it.
  //
  // 日本語
  // マーカーは帰属ありのテンプレートでの重大度の信号。帰属なしの投稿では、マーカー無しで未解決エントリを列挙する。
  const marker = attribution ? `${CRITICAL_PREFIX} ` : '';
  for (const { reason, heads } of groups) {
    // Escaped per rendered LINE (see the duplicate list): `</li>` closes a
    // `<details>` but not a RAWTEXT element, so one `<textarea>` in an
    // entry folded the rest of the body away (#9940 review, round 30
    // reverse audit).
    //
    // 日本語
    // 描画される「行」ごとにエスケープする（重複一覧を参照）: `</li>` は `<details>` を閉じるが RAWTEXT 要素は
    // 閉じないので、エントリ中の `<textarea>` 1 つで本文の残りが折りたたまれて消えた（#9940 のレビュー、
    // ラウンド 30 のリバース監査）。
    if (heads.length === 1) {
      lines.push(
        escapeTagOpeners(
          `- ${marker}${heads[0]}${reason === null ? '' : ` — ${reason}`}`,
        ),
      );
    } else {
      lines.push(
        escapeTagOpeners(`- ${marker}${heads.length} entries — ${reason}:`),
        ...heads.map((head) => escapeTagOpeners(`  - ${head}`)),
      );
    }
  }
  // 【補足】戻り値は Bi 型（{ en, zh }）。本文は英語と中国語（zh）の二言語で組み立てられ、後で一つに折り込まれる。
  return {
    en: `Unresolved, please confirm:\n\n${lines.join('\n')}`,
    zh: `未决，请确认：共 ${cannotTell.length} 条（原文未翻译，列表见上方英文部分）。`,
  };
}

// The input arrives as JSON a model wrote, and the skill tells it to omit
// fields that do not apply — so absence is normal and means zero/empty. What
// must never pass is a PRESENT field of the wrong shape: `undefined + 1` is
// NaN, and NaN fails both `c >= 1` and `s >= 1`, which once turned a
// body-Critical-only input into an APPROVE that dropped the only blocker.
//
// 日本語
// 入力はモデルが書いた JSON として届き、スキルは該当しないフィールドを省くよう指示している — だから欠落は
// 正常で、ゼロ/空を意味する。決して通してはならないのは、形の違う「存在する」フィールドである:
// `undefined + 1` は NaN で、NaN は `c >= 1` も `s >= 1` も満たさない。これがかつて、本文 Critical だけの
// 入力を、唯一のブロッカーを落とした APPROVE に変えてしまった。
function toCount(value: unknown, field: string): number {
  if (value === undefined || value === null) return 0;
  // The Step 7 prose prescribes a COUNT for these fields —
  // `suggestionsDiscarded` above all — but runs following older skill
  // revisions wrote the LIST of discarded items and used to die at this gate
  // after hours of analysis. Its length IS the count, so count it rather than
  // refuse: `[]` is zero, `["a", "b"]` is two.
  //
  // 日本語
  // Step 7 の散文はこれらのフィールド — とりわけ `suggestionsDiscarded` — に「件数」を規定しているが、
  // 古いスキルの版に従った実行は破棄項目の「リスト」を書き、何時間もの分析の後にこのゲートで落ちていた。
  // その長さこそが件数なので、拒否せず数える: `[]` は 0、`["a", "b"]` は 2。
  if (Array.isArray(value)) return value.length;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TypeError(
      `compose-review: ${field} must be a non-negative integer, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/**
 * `toCount`'s acceptance as a total function: the count when `toCount`
 * accepts the value, undefined when it would throw. A caller OUTSIDE this
 * boundary that merges into a count without owning the refusal — submit's
 * Aone anchor gate — decides "merge or leave for compose" through the SAME
 * acceptance table, so the two reads can never drift.
 *
 * 日本語
 * `toCount` の受け入れ判定を全域関数（total function）にしたもの: `toCount` が値を受け入れるならその件数、
 * 例外を投げるなら undefined。この境界の「外」で、拒否の責任を持たずに件数へマージする呼び出し側 —
 * submit の Aone アンカーゲート — は、「マージするか compose に任せるか」を「同じ」受け入れ表で決めるので、
 * 2 つの読みがずれることはない。
 */
export function tryToCount(value: unknown): number | undefined {
  try {
    return toCount(value, '');
  } catch {
    return undefined;
  }
}

// 【補足】文字列配列フィールドの境界検証。欠落は空配列、形が違えば TypeError。
function toStringList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) {
    throw new TypeError(
      `compose-review: ${field} must be an array of strings, got ${JSON.stringify(value)}`,
    );
  }
  // A copy. The caller's array is not ours to push into, and coverage-derived
  // entries are appended to these lists — a programmatic caller that reused one
  // across two calls would find the first call's caps in the second.
  //
  // 日本語
  // コピーを返す。呼び出し側の配列にこちらが push してよいわけではなく、カバレッジから導出したエントリは
  // これらのリストに追加される — 2 回の呼び出しで同じ配列を使い回すプログラム的な呼び出し側は、
  // 1 回目の上限が 2 回目に残っているのを見ることになる。
  return [...(value as string[])];
}

/**
 * One model-written list field, normalized for render. Entries render in the
 * posted body above the canonical footer, so each is stripped of a relocated
 * footer — per entry, not on the assembled body: the `$`-anchored strip regex
 * only sees an entry's end, before the footer is appended, and a forged footer
 * inside one would otherwise post directly above the canonical footer. Entries
 * that normalize to nothing drop, so the field's count never overclaims its
 * rendered list. The attribution-off leg routes through the full fixpoint
 * chain like every other attribution-off body part: duplicates entries are
 * transcribed from earlier rounds' posted findings, and every attribution-on
 * round posts visible prefixes — a surviving marker or forged attribution
 * line here would be the only attribution the post carries.
 *
 * 日本語
 * モデルが書いたリストフィールド 1 つを描画用に正規化したもの。エントリは投稿本文の正規フッターの上に
 * 描画されるので、各エントリから移動してきたフッターを除去する — 組み立てた本文に対してではなくエントリ
 * ごとに: `$` アンカーの除去正規表現はフッターが付け足される前の、エントリの末尾しか見ず、エントリ内の
 * 偽造フッターは、そうしなければ正規フッターの真上に投稿されてしまう。正規化して何も残らないエントリは
 * 落とすので、フィールドの件数が描画された一覧より多く主張することはない。帰属オフの経路は、他の帰属オフ
 * 本文部品と同様に不動点まで繰り返す連鎖全体を通す: 重複エントリは前のラウンドの投稿済み指摘から
 * 書き写されたもので、帰属オンのラウンドはすべて見える接頭辞を投稿する — ここで残ったマーカーや偽造
 * 帰属行は、投稿が持つ唯一の帰属になってしまう。
 */
function strippedList(
  input: ComposeReviewInput,
  key: 'suggestionsDroppedAsDuplicates',
  attribution: boolean,
): string[] {
  return toStringList(input[key], key)
    .map((entry) => quotedProse(entry, attribution))
    .filter((entry) => entry.trim() !== '');
}

// Booleans get the same boundary treatment as the counts: the JSON is
// model-written, and a stringified `"false"` is truthy — it once stood to
// fire the downgrade sentence on a review that was never downgraded, and to
// publish the diff-only warning on a run that fetched its context fine.
//
// 日本語
// 真偽値も件数と同じ境界の扱いを受ける: JSON はモデルが書いたもので、文字列化された `"false"` は truthy
// （真と評価される）— かつて、格下げされていないレビューで格下げの文を出し、コンテキストを問題なく
// 取得した実行で「差分のみ」の警告を公開しかけたことがある。
function toBool(value: unknown, field: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== 'boolean') {
    throw new TypeError(
      `compose-review: ${field} must be a boolean, got ${JSON.stringify(value)}`,
    );
  }
  return value;
}

// 【補足】このモジュールの中心関数。ComposeReviewInput（モデルの状態 + CLI 境界が数えた値）から
// ComposeReviewResult（GitHub に投稿する event と body、ほか付随情報）を決定的に計算する。
// 呼び出し元: このファイル下部の composeReviewCommand ハンドラー（`qwen review compose-review`）と、
// submit.ts（投稿直前に同じ計算をやり直す）。大まかな流れ:
// 1. 前ラウンドの台帳事実（prevLedgerFacts）を一度だけ読み、ラウンド番号・streak 等を確定する。
// 2. 収束（churn / flat-trend）の判定と、クリティカル下限の強制（floorEnforcedReroute）。
// 3. composeReviewBody() が件数（C / S）と各種上限（カバレッジ、検証、lint など）からイベントを決め、
//    二言語の本文を組み立てて予算内に収める。
// 4. その後 ledgerMarkerFor() で次ラウンド用の台帳マーカーを作り、本文に付ける。
// `cliVersion = 'unknown'` のような既定値付き引数は、Java のオーバーロードの代わりになる。
export function composeReview(
  input: ComposeReviewInput,
  cliVersion = 'unknown',
  attribution = true,
  /**
   * The model identity the RUNTIME publishes as active — `QWEN_CODE_MODEL`,
   * injected by the two CLI boundaries from the environment the session
   * exports. The marker's anchor certifies with THIS, never with the
   * model-written state field alone; `input.modelId` is the fallback for
   * runs no session published. Undefined in tests that call this directly.
   *
   * 日本語
   * ランタイムが現在アクティブとして公開しているモデルの識別子 — `QWEN_CODE_MODEL`。2 つの CLI 境界が、
   * セッションがエクスポートした環境から注入する。マーカーのアンカーは、モデルが書いた状態フィールド
   * 単独ではなく「これ」で認証する。`input.modelId` は、どのセッションも公開しなかった実行のための代替。
   * これを直接呼ぶテストでは undefined。
   */
  runtimeModelId?: string,
): ComposeReviewResult {
  // One read, one round: the deferred-suggestions clause and the ledger
  // marker both name this round, and each reading the side file for itself
  // would let a mid-compose update publish two different round numbers in
  // one review. The approach baseline and the previous volume ride out of
  // the same read for the same reason — a marker pairing one round's number
  // with another's baseline or count is a record nobody can read back.
  //
  // 日本語
  // 読み込みは一度、ラウンドも一つ: 先送り提案の節と台帳マーカーの両方がこのラウンドを名指すので、
  // それぞれがサイドファイルを自分で読むと、compose の途中での更新により一つのレビューに 2 つの異なる
  // ラウンド番号が公開されうる。アプローチの基準線と前回の量も、同じ理由で同じ読み込みから取り出す —
  // あるラウンドの番号と別のラウンドの基準線や件数を組み合わせたマーカーは、誰も読み戻せない記録である。
  const prevFacts = prevLedgerFacts(input.planPath, runtimeModelId);
  const prevRound = prevFacts.round;
  // The convergence verdict, decided HERE — beside the one side-file read
  // that owns `prevRound` — and never inside the body composer, so this
  // round's number, its streak and its census cannot come from two reads
  // that disagree.
  //
  // Three states, and the middle one is the one worth spelling out:
  //   above the bar  → the streak advances and may reach the filing bar;
  //   below the bar  → the streak RESETS: a round that converged says so;
  //   not measured   → the streak is CARRIED, neither advanced nor reset.
  // Absence is a fact about this run — a non-PR target, a skill revision
  // predating the field, an age reference the round could not validate — and
  // reading it as "converging" would let one unmeasurable round wipe a
  // standing claim about the pull request.
  // The census is the model-written half of this trigger, so it gets the
  // module's one-sided cross-check before it can arm anything: a FRESH
  // finding only exists as something this round REPORTS — an inline draft, a
  // body Critical, a deferral — so a denominator past everything reported,
  // all three channels counted together, is a census this round cannot have
  // measured. Refused as no census at all — the streak carries, exactly as
  // absence does — or a round that reported nothing could file the
  // non-convergence blocker on the model's say-so alone.
  //
  // 日本語
  // 収束の判定は「ここで」— `prevRound` を所有する唯一のサイドファイル読み込みの横で — 決め、本文組み立て
  // 処理の中では決して決めない。これにより、このラウンドの番号・streak・集計が、食い違う 2 回の読み込みから
  // 来ることはない。
  //
  // 3 つの状態があり、説明する価値があるのは真ん中のもの:
  // 基準を超える → streak が進み、起票（filing）の基準に達しうる。
  // 基準を下回る → streak はリセットされる: 収束したラウンドはそう言う。
  // 測定されていない → streak は持ち越され（CARRIED）、進みもリセットもされない。
  // 欠落はこの実行についての事実 — PR 以外のターゲット、このフィールドより古いスキルの版、ラウンドが検証
  // できなかった年齢の基準 — であり、それを「収束中」と読むと、測定できないラウンド 1 回で PR についての
  // 有効な主張が消されてしまう。
  // 集計はこのトリガーのうちモデルが書く半分なので、何かを作動させる前にモジュールの片側の突き合わせを
  // 受ける: 「新規（FRESH）」の指摘は、このラウンドが「報告する」もの — インラインの起草、本文 Critical、
  // 先送り — としてしか存在しないので、3 経路すべてを合わせた報告総数を超える分母は、このラウンドが
  // 測定できたはずのない集計である。集計なしとして拒否する — 欠落と同様に streak は持ち越される —
  // さもないと、何も報告しなかったラウンドが、モデルの言い分だけで非収束ブロッカーを起票できてしまう。
  const reportedThisRound =
    (Array.isArray(input.draftedComments) ? input.draftedComments.length : 0) +
    (Array.isArray(input.bodyCriticals) ? input.bodyCriticals.length : 0) +
    (Array.isArray(input.deferredSuggestions)
      ? input.deferredSuggestions.length
      : 0);
  // Round 1 has no predecessor whose fixes could have induced anything, so a
  // census there is the same impossible shape `churnCensusOf` refuses for
  // `induced > fresh` — refused symmetric with the round-0 streak guard in
  // `prevLedgerFacts`. A legitimate round-1 census can only carry
  // `induced = 0`, which never trips the bar, so this changes no verdict.
  // Context-unavailable is the OTHER unmeasurable state: the fix-induced
  // test's age operand cannot be computed without a context, so a census
  // presented under it cannot have come from the mechanical test that
  // defines "measured". SKILL tells the round to omit the field there; this
  // refusal is the module's half, symmetric with round 1 — absence then
  // carries the streak, exactly as an unmeasured round must.
  // A stop re-rule is the THIRD unmeasurable state: no agents ran, so
  // nothing this round could have derived a fresh/induced split — every
  // posted entry is a carried-id re-assertion the grant itself proves is
  // NOT fresh, which is exactly what let a model-written census satisfy
  // the fresh <= reported cross-check and mint the non-convergence blocker
  // over a round that measured nothing. Refused as null so the streak
  // CARRIES rather than resets, like the other two.
  //
  // 日本語
  // ラウンド 1 には、その修正が何かを誘発しえた前ラウンドが無いので、そこでの集計は `churnCensusOf` が
  // `induced > fresh` について拒否するのと同じ「ありえない形」である — `prevLedgerFacts` のラウンド 0 の
  // streak ガードと対称に拒否する。正当なラウンド 1 の集計は `induced = 0` しか持ちえず、それは基準に
  // 決して達しないので、これでどの判定も変わらない。
  // context-unavailable はもう一つの測定不能な状態: fix-induced テストの年齢の被演算子はコンテキスト無しでは
  // 計算できないので、その下で提示された集計は、「測定済み」を定義する機械的なテストから来たはずがない。
  // SKILL はそこではラウンドにフィールドを省くよう指示している。この拒否はモジュール側の半分で、ラウンド 1
  // と対称 — その場合、欠落は streak を持ち越す。測定されていないラウンドはまさにそうあるべきである。
  // 停止の再裁定は 3 つ目の測定不能な状態: エージェントは走っていないので、このラウンドの何も新規/誘発の
  // 内訳を導出できない — 投稿されるエントリはすべて、付与処理自体が「新規ではない」と証明する、id を
  // 持ち回った再主張である。まさにそれが、モデルが書いた集計に fresh <= reported の突き合わせを満たさせ、
  // 何も測定していないラウンドで非収束ブロッカーを発行させてしまった。他の 2 つと同様、streak がリセット
  // ではなく持ち越されるよう null として拒否する。
  const readCensus =
    prevRound === 0 ||
    input.contextUnavailable === true ||
    input.stopReRule !== undefined
      ? null
      : churnCensusOf(input.convergence);
  const churnCensus =
    readCensus !== null && readCensus.fresh > reportedThisRound
      ? null
      : readCensus;
  const churnAbove = aboveChurnBar(churnCensus);
  // Below-minimum carries like absent: a census under CHURN_MIN_FRESH is a
  // round that could not measure — a ratio over two or three findings is
  // rounding, not a trend — and a round that could not measure carries the
  // count without adding to it, exactly as the field's contract says.
  // Resetting it instead zeroed a standing claim on the looping shape this
  // exists for: above-bar rounds alternating with small ones never reached
  // the filing bar.
  //
  // 日本語
  // 最小値未満は欠落と同様に持ち越す: CHURN_MIN_FRESH 未満の集計は測定できなかったラウンドである —
  // 2〜3 件の指摘に対する比率は端数であって傾向ではない — そして測定できなかったラウンドは、フィールドの
  // 約束どおり、件数を足さずに持ち越す。代わりにリセットすると、これが対象とするループの形で有効な主張が
  // ゼロにされた: 基準超えのラウンドと小さいラウンドが交互に来ると、起票の基準に決して達しなかった。
  const churnRounds = churnAbove
    ? Math.min(prevFacts.churnRounds + 1, LEDGER_MAX_ROUND)
    : churnCensus === null || churnCensus.fresh < CHURN_MIN_FRESH
      ? prevFacts.churnRounds
      : 0;
  // Filing needs THIS ROUND above the bar — not merely a streak, and not a
  // streak beside any census. The streak arrives from a posted review body,
  // which is another account's writable surface, and a forged `churnRounds`
  // gated on nothing else would block an arbitrary pull request; requiring
  // this round's own census above the bar bounds the worst a forgery can do.
  // The explicit `churnAbove` is load-bearing now that a below-minimum
  // census CARRIES the streak: a carried streak at the bar beside a
  // three-finding census satisfies `churnCensus && churnRounds >=
  // CHURN_STREAK_TO_FILE` without this round measuring anything, and the
  // guard is what keeps the blocker off it. Reaching the bar still takes at
  // least two above-bar rounds — carrying never adds — so a filed blocker
  // always has its two counted rounds behind it.
  //
  // 日本語
  // 起票には「このラウンド」が基準を超えていることが必要 — 単に streak があるだけでも、任意の集計の横に
  // streak があるだけでもだめ。streak は投稿済みのレビュー本文から来るが、それは別アカウントが書き込める面で
  // あり、他に何の条件も無い偽造 `churnRounds` は任意の PR をブロックできてしまう。このラウンド自身の集計が
  // 基準を超えていることを要求すれば、偽造でできる最悪の事態に上限ができる。最小値未満の集計が streak を
  // 持ち越すようになった今、明示的な `churnAbove` は重要な役割を担う: 基準に達した持ち越し streak が 3 件の
  // 指摘の集計の横にあると、このラウンドが何も測定していないのに `churnCensus && churnRounds >=
  // CHURN_STREAK_TO_FILE` を満たしてしまい、このガードがブロッカーをそこから遠ざけている。基準に達するには
  // 依然として少なくとも 2 回の基準超えラウンドが必要 — 持ち越しは決して足さない — ので、起票された
  // ブロッカーには常に数えられた 2 ラウンドが裏にある。
  const nonConvergence =
    churnAbove && churnCensus && churnRounds >= CHURN_STREAK_TO_FILE
      ? nonConvergenceCritical(
          churnCensus,
          churnRounds,
          Math.min(prevRound + 1, LEDGER_MAX_ROUND),
        )
      : null;
  // The previous round as the convergence signal reads it. Hoisted out of
  // the `composeReviewBody` call because TWO consumers read it now — the
  // floor's early trigger below and the rendered diagnosis — and two
  // hand-built copies of one recovery is the drift class this file's header
  // exists to prevent.
  //
  // 日本語
  // 収束信号が読む形での前ラウンド。`composeReviewBody` の呼び出しから外へ引き上げたのは、今は「2 つ」の
  // 利用側 — 下の下限の早期トリガーと描画される診断 — がこれを読むからで、一つの復元を手作業で 2 回
  // 組み立てるのは、このファイルのヘッダーが防ぐために存在する「ずれ」の類である。
  const prevForConvergence = {
    ...(prevFacts.posted === undefined ? {} : { posted: prevFacts.posted }),
    findings: prevFacts.findings,
    closed: prevFacts.closed,
    truncated: prevFacts.truncated,
    complete: prevRound > 0 && !prevFacts.truncated,
    round: prevRound,
    anchored: prevFacts.anchored,
    foreign: prevFacts.foreign,
    merged: prevFacts.merged,
    anonymousAdoption: prevFacts.anonymousAdoption,
    ...(prevFacts.floor === undefined ? {} : { floor: prevFacts.floor }),
    ...(prevFacts.fresh === undefined ? {} : { fresh: prevFacts.fresh }),
  };
  // The flat-trend streak (#9903): does this round's first-time-finding
  // rate fall? Measured through the ONE `diagnoseConvergence` statement —
  // the same function the body renders from, never a restated predicate —
  // over the PRE-reroute drafts. Every round that can ADVANCE the streak
  // ran its predecessor under an open floor (a `c` predecessor trips the
  // trend's own `floorChanged` guard), so on the advancing rounds no
  // reroute was in flight there either — the measurement and the rendered
  // diagnosis share one basis. The one round where the two differ is the
  // ENGAGING round itself: this measurement still sees the full draft set,
  // while enforcement strips it before the body renders — and the
  // `floorChanged` guard then keeps the rendered trend silent, so the
  // difference never publishes a number it could contradict.
  //
  // Three states, deliberately simpler than the churn streak's: a firing
  // round ADVANCES, any other round RESETS — there is no
  // carry-on-unmeasured, because the cheap error here is a wiped streak
  // (one delayed engagement), never a false one (Suggestions silently
  // deferred on insufficient evidence). The trend is computed with this
  // round's floor as OPEN: the trigger is what may close it, so its own
  // `floorChanged` guard must compare against the pre-trigger posture —
  // and a predecessor that posted CLOSED genuinely is not a comparable
  // point, which the guard then says on its own.
  //
  // Past the bar the streak is PINNED, not re-measured: the floor it
  // engaged moves fresh Suggestions into the deferral channel, so the
  // posted-set trend goes quiet precisely because the floor is working —
  // re-measuring would release it the round after it engaged, and the
  // guard's posture comparison would flap it at period two. The pin is the
  // latch: engagement holds on the recorded streak until the round-6 rule
  // takes over anyway. A context-unavailable round measures nothing here
  // (its recovered ledger could not be re-vouched), so it neither advances
  // nor — while pinned — releases: the latch survives the blip, and the
  // floor's own context-unavailable arm stays disengaged for that round.
  //
  // 日本語
  // 平坦傾向の streak（#9903）: このラウンドの初出指摘の割合は下がっているか？ 唯一の `diagnoseConvergence`
  // の記述 — 本文の描画にも使う同じ関数で、書き直した述語ではない — を通して、付け替え「前」の起草に対して
  // 測る。streak を「進められる」ラウンドはどれも、前ラウンドを下限オープンの下で実行している（`c` の前ラウンドは
  // 傾向自身の `floorChanged` ガードに引っかかる）ので、進めるラウンドではそこでも付け替えは起きておらず —
  // 測定と描画される診断は一つの基準を共有する。両者が異なる唯一のラウンドは「発動する」ラウンドそのもの:
  // この測定はまだ起草集合全体を見るが、強制は本文の描画前にそれを削る — そして `floorChanged` ガードが
  // 描画される傾向を沈黙させるので、その差が矛盾しうる数字を公開することはない。
  //
  // 3 つの状態があり、意図的に churn の streak より単純: 発火したラウンドは進め、それ以外のラウンドは
  // リセットする — 「測定なしなら持ち越し」は無い。ここで安くつく誤りは streak が消えること（発動が 1 回
  // 遅れる）であって、誤った streak（不十分な証拠で Suggestion が黙って先送りされる）ではないからである。
  // 傾向はこのラウンドの下限をオープンとして計算する: 下限を閉じうるのはトリガーなので、その `floorChanged`
  // ガードはトリガー前の姿勢と比較しなければならない — そして閉じた状態で投稿した前ラウンドは本当に比較
  // 可能な点ではなく、ガードが自らそれを言う。
  //
  // 基準を超えた streak は再測定せず「固定（PINNED）」する: 発動した下限は新規の Suggestion を先送り経路へ
  // 移すので、投稿集合の傾向が静かになるのは、まさに下限が働いているからである — 再測定すると発動の次の
  // ラウンドで解除してしまい、ガードの姿勢比較は周期 2 でばたつかせる。固定はラッチ（latch）である:
  // 発動は記録された streak の上で保持され、いずれラウンド 6 の規則が引き継ぐ。context-unavailable のラウンドは
  // ここでは何も測定しない（復元した台帳を再保証できない）ので、進めることも — 固定中は — 解除することもない:
  // ラッチは一時的な不調を乗り越え、そのラウンドでは下限自身の context-unavailable 分岐は解除されたままになる。
  const prevFlat = prevFacts.flatRounds;
  const flatLatched = prevFlat >= FLAT_STREAK_TO_ENGAGE;
  // The measurement is gated where the arm is gated: the trigger lives ONLY
  // in the `auto` arm, and a round the operator ran under an explicit floor
  // is not a measurement the auto posture licensed. `suggestion` turns the
  // posture off, and `critical` suppresses the posted set the trend reads —
  // yet the measurement below cannot see either, because it computes the
  // trend as this round's floor were open and the marker vocabulary has no
  // letter for `suggestion` (both stamp `o`, and the trend's `floorChanged`
  // guard compares only what the markers recorded). Left ungated, such a
  // round advances the streak and the latch then engages off rounds the
  // operator had explicitly taken out of the posture — the false-engagement
  // direction the error asymmetry above excludes. Absence folds to `auto`
  // exactly as `criticalFloorKind` does; an unrecognisable floor is a
  // posture this module cannot read and advances nothing — fail open.
  //
  // 日本語
  // 測定は分岐が条件付けされているのと同じ場所で条件付けする: トリガーは `auto` 分岐の中にしか無く、運用者が
  // 明示的な下限で実行したラウンドは、auto 姿勢が許可した測定ではない。`suggestion` は姿勢をオフにし、
  // `critical` は傾向が読む投稿集合を抑え込む — だが下の測定はどちらも見えない。このラウンドの下限が
  // オープンであるかのように傾向を計算し、マーカーの語彙には `suggestion` を表す文字が無い（どちらも `o` を
  // 刻み、傾向の `floorChanged` ガードはマーカーが記録したものしか比較しない）からである。条件付けしないと、
  // そのようなラウンドが streak を進め、ラッチは運用者が明示的に姿勢から外したラウンドに基づいて発動して
  // しまう — 上の誤りの非対称性が排除する「誤った発動」の方向。欠落は `criticalFloorKind` と同様に `auto` に
  // 畳み込む。認識できない下限はこのモジュールが読めない姿勢であり、何も進めない — フェイルオープン。
  const foldedFloor = normalizeSeverityFloor(input.severityFloor);
  const floorIsAuto =
    foldedFloor === 'auto' ||
    (foldedFloor === undefined &&
      (input.severityFloor === undefined || input.severityFloor === null));
  const flatFires =
    !flatLatched &&
    input.contextUnavailable !== true &&
    floorIsAuto &&
    diagnoseConvergence({
      round: Math.min(prevRound + 1, LEDGER_MAX_ROUND),
      // Only the trend matters below; the diagnosis's display volume is
      // filled from the posting set inside `composeReviewBody`.
      //
      // 日本語
      // 下で意味があるのは傾向だけ。診断の表示用の量は `composeReviewBody` 内で投稿集合から埋める。
      posted: Array.isArray(input.draftedComments)
        ? input.draftedComments.length
        : 0,
      prev: prevForConvergence,
      drafts: draftedFindingsOf(input.draftedComments),
      floor: 'o',
    })?.volumeNotShrinking === true;
  const flatRounds = flatLatched
    ? prevFlat
    : flatFires
      ? Math.min(prevFlat + 1, LEDGER_MAX_ROUND)
      : 0;
  const signalEngaged = flatRounds >= FLAT_STREAK_TO_ENGAGE;
  // The floor, enforced before anything is composed or counted: everything
  // downstream — the counts, the body, the ledger marker — must describe
  // the set that actually posts. `contextUnavailable` is read leniently
  // here (`=== true`); the authoritative shape check stays in
  // `composeReviewBody`, which runs on the same input immediately after
  // and throws the same TypeError either way.
  // The plan's own posture record (#10104) — the third evidence source the
  // resolution reads, so a fix-audit round's posting bar can never disagree
  // with the shape it already ran.
  //
  // 日本語
  // 下限は、何かを組み立てたり数えたりする前に強制する: 下流のすべて — 件数、本文、台帳マーカー — は
  // 実際に投稿される集合を記述しなければならない。`contextUnavailable` はここでは緩く読む（`=== true`）。
  // 正式な形の検査は `composeReviewBody` に残す。それは直後に同じ入力に対して実行され、どちらにせよ同じ
  // TypeError を投げる。
  // 計画自身の姿勢の記録（#10104） — 解決処理が読む 3 つ目の証拠源。これにより fix-audit ラウンドの投稿基準が、
  // すでに実行した形と食い違うことはない。
  const fixAuditPlan = fixAuditShapeFacts(input.planPath) !== null;
  const reroute = floorEnforcedReroute(
    input.severityFloor,
    input.contextUnavailable === true,
    prevRound,
    Array.isArray(input.draftedComments) ? input.draftedComments : [],
    signalEngaged,
    fixAuditPlan,
  );
  // The one resolution, read by the enforcement above and reported by the
  // diagnosis below — and stamped into this round's marker, so the NEXT round
  // can tell a posture change from a loop that will not settle.
  //
  // 日本語
  // 唯一の解決結果。上の強制が読み、下の診断が報告する — そしてこのラウンドのマーカーに刻まれるので、
  // 「次の」ラウンドは姿勢の変化と収束しないループを区別できる。
  const floorKind = criticalFloorKind(
    input.severityFloor,
    input.contextUnavailable === true,
    prevRound,
    signalEngaged,
    fixAuditPlan,
  );
  // Whether the PLAN's own record is the only thing licensing that
  // resolution (#10136 round 23). The plan is CLI-written content behind a
  // MODEL-written path — which is why `authorization.ts` refuses to let it
  // fill the host identity axis — so where the arms that read CLI-side
  // facts could not reach the same answer, the licence rests on a file the
  // model path can rewrite. That is the intended behaviour (the alternative
  // is a round that narrowed its coverage on the posture and then posts
  // Suggestions in full), but it is not a fact the body may leave implied:
  // the same run states the reduction it made, so it states what licensed
  // the reduction's posting half.
  //
  // 日本語
  // その解決を許可しているのが計画（PLAN）自身の記録「だけ」かどうか（#10136 ラウンド 23）。計画は CLI が
  // 書いた内容だが、そのパスはモデルが書く — だから `authorization.ts` はそれにホスト識別の軸を埋めさせない —
  // ので、CLI 側の事実を読む分岐が同じ答えに達しなかった場合、許可はモデルのパスが書き換えうるファイルに
  // 依存している。それは意図した挙動だが（代替は、姿勢を前提にカバレッジを狭めたラウンドが Suggestion を
  // 全部投稿すること）、本文が暗黙のままにしてよい事実ではない: 同じ実行が自分の行った縮小を述べるので、
  // その縮小の投稿側の半分を何が許可したかも述べる。
  const planOnlyFloorLicence =
    floorKind !== undefined &&
    fixAuditPlan === true &&
    criticalFloorKind(
      input.severityFloor,
      input.contextUnavailable === true,
      prevRound,
      signalEngaged,
      false,
    ) === undefined;
  // 【補足】effective は下限強制で一部の起草コメントを取り除いた後の入力。以降の件数・本文・台帳はすべてこれを使う
  // （スプレッド構文 `{ ...input, ... }` で元の input を変更せずに新しいオブジェクトを作る＝イミュータブルな更新）。
  let effective = input;
  if (reroute.indices.length > 0) {
    const drop = new Set(reroute.indices);
    effective = {
      ...input,
      draftedComments: (input.draftedComments ?? []).filter(
        (_, i) => !drop.has(i),
      ),
      // The seam counts were derived from the pre-enforcement drafts by the
      // boundary; keep them in agreement with the set that remains — each
      // severity by the entries the reroute moved at that severity, since
      // the Critical arm (#10291) moves blockers too, and a `C` still
      // counting a moved Critical would block on a finding the body records
      // as deferred. Both shapes `toCount` accepts adjust — the number, and
      // the legacy list form counted by its length — or an array-shaped
      // seam would skip the adjustment and the count would disagree with
      // the reduced posting set. Clamped: a caller whose count already
      // disagreed with its drafts must degrade to a wrong-but-composable
      // zero, never to a toCount refusal that loses the round.
      //
      // 日本語
      // 継ぎ目の件数は境界が強制前の起草から導出したもの。残った集合と一致させる — 重大度ごとに、付け替えが
      // その重大度で移したエントリの数だけ減らす。Critical 分岐（#10291）もブロッカーを移すので、移した Critical を
      // まだ数えている `C` は、本文が先送りと記録している指摘でブロックしてしまう。`toCount` が受け付ける両方の形
      // — 数値と、長さで数える旧来のリスト形式 — を調整する。さもないと配列形の継ぎ目は調整を飛ばし、件数が
      // 縮小した投稿集合と食い違う。下限 0 でクランプする: 件数がすでに起草と食い違っていた呼び出し側は、
      // ラウンドを失う toCount の拒否ではなく、誤っているが組み立て可能なゼロに劣化しなければならない。
      ...adjustedSeam(
        'suggestionsInline',
        input.suggestionsInline,
        reroute.entries.filter((e) => e.severity === 'Suggestion').length,
      ),
      ...adjustedSeam(
        'criticalsInline',
        input.criticalsInline,
        reroute.entries.filter((e) => e.severity === 'Critical').length,
      ),
    };
  }
  // The posted work list, built ONCE here rather than inside the marker:
  // three consumers share one id space — the marker that stamps it, the
  // closure mint below, and the successor-chain check inside the diagnosis,
  // which reads this round's findings as the build stamped them.
  //
  // 日本語
  // 投稿される作業リストを、マーカーの中ではなくここで「一度だけ」作る: 3 つの利用側が一つの id 空間を共有する
  // — それを刻むマーカー、下のクローズの発行、そして診断内の後継チェーンの検査（このラウンドの指摘を、
  // 構築処理が刻んだとおりに読む）。
  const carriedWorkList = {
    ids: new Set(prevFacts.findings.map((f) => f.id)),
    // A round that recovered NO predecessor knows nothing about which ids
    // were real — the id space is shared across environments and a first
    // round on a machine with no side file is the ordinary case — so it
    // cannot call a claimed id a stray. Only a recovered, untruncated list
    // is evidence of absence.
    //
    // 日本語
    // 前ラウンドを一切復元できなかったラウンドは、どの id が本物だったかについて何も知らない — id 空間は
    // 環境をまたいで共有され、サイドファイルの無いマシンでの最初のラウンドはごく普通のケース — ので、主張された
    // id を迷子（stray）とは呼べない。「無いこと」の証拠になるのは、復元され切り詰められていないリストだけ。
    complete: prevRound > 0 && !prevFacts.truncated,
  };
  // The enforcement reading, computed ONCE for the three consumers that act
  // on it — the reroute above read it through `floorEnforcedReroute`, the
  // deferral split in the ledger build and the body read it here, and the
  // mechanism-health check reports it — so no two can resolve the floor
  // differently within one compose.
  //
  // 日本語
  // 強制側の読みを、それに基づいて動く 3 つの利用側のために「一度だけ」計算する — 上の付け替えは
  // `floorEnforcedReroute` を通して読み、台帳構築と本文での先送りの振り分けはここで読み、仕組みの健全性
  // チェックはそれを報告する — これにより、一つの compose の中で 2 つの利用側が下限を異なって解決することはない。
  const floorInEffect = criticalFloorInEffect(
    input.severityFloor,
    input.contextUnavailable === true,
    prevRound,
    signalEngaged,
    fixAuditPlan,
  );
  const postedLedger = buildPostedLedger(
    effective,
    Math.min(prevRound + 1, LEDGER_MAX_ROUND),
    carriedWorkList,
    floorInEffect,
  );
  // The closures this round mints (#9905): the previous work list's
  // Criticals this round does not re-post — `fixed` and `superseded` both
  // read as closure, and a positional diff needs no more. Minted ONLY where
  // absence from the posting set MEANS "ruled fixed" — the same honesty
  // rule the anchor applies, one consumer down, with the SAME legs the
  // sibling `openCriticals` gate applies to the identical inference: a
  // PARTIAL previous list (a vanished id may be the byte budget, not a
  // ruling) and a PURE-FOREIGN list whose entries are a stranger's, not a
  // shortened version of this account's (#9526), and an ANONYMOUSLY ADOPTED
  // list — the persist seam's machine-readable record that the file's
  // findings were adopted with no identity to vouch them, which walks
  // through this inference exactly like a pure-foreign one. The anchor's
  // fail-closed
  // predicate — `anchorFailsClosed(cappedBy, scopeUnproven, …)` — binds the
  // closures too, at the diagnosis and the marker where `cappedBy` and
  // `scopeUnproven` are known (this function returns before the body
  // computes them): a closure is the inference "ruled fixed", and a round
  // that could not show it READ the diff — or that publicly answered
  // "cannot tell" on a Critical — cannot support it. In all of them the
  // mint stays silent rather than guesses — thin history stays silent.
  //
  // 日本語
  // このラウンドが発行するクローズ（#9905）: 前の作業リストの Critical のうち、このラウンドが再投稿しないもの —
  // `fixed` も `superseded` もクローズと読み、位置の差分以上のものは要らない。発行するのは、投稿集合に
  // 無いことが「fixed と裁定された」を「意味する」場合だけ — アンカーが適用するのと同じ誠実さの規則を一段下の
  // 利用側に適用し、兄弟の `openCriticals` ゲートが同一の推論に適用するのと「同じ」条件を使う:
  // 部分的な（PARTIAL）前リスト（消えた id は裁定ではなくバイト予算のせいかもしれない）、純粋に他者の
  // （PURE-FOREIGN）リスト（エントリはこのアカウントのものを短くしたものではなく見知らぬ人のもの、#9526）、
  // そして匿名で採用された（ANONYMOUSLY ADOPTED）リスト — ファイルの指摘が保証する識別子なしに採用された
  // という永続化の継ぎ目の機械可読な記録で、純粋に他者のものとまったく同じようにこの推論を通り抜けてしまう。
  // アンカーのフェイルクローズ述語 — `anchorFailsClosed(cappedBy, scopeUnproven, …)` — はクローズも拘束する。
  // これは `cappedBy` と `scopeUnproven` が分かる診断とマーカーの時点で行う（この関数は本文がそれらを計算する
  // 前に戻る）: クローズは「fixed と裁定された」という推論であり、差分を読んだことを示せなかったラウンド —
  // あるいは Critical に公然と「cannot tell」と答えたラウンド — はそれを支えられない。これらすべての場合で、
  // 発行は推測せず沈黙する — 薄い履歴は沈黙する。
  const postedIds = new Set(postedLedger?.findings.map((f) => f.id) ?? []);
  // Claim identity, not id identity: a claim this round RE-POSTS without a
  // carried id — a gate Critical regenerated from the report, a model
  // re-post the readback lost — gets a FRESH id in the build (or no build
  // entry at all), so the original is absent from `postedIds` while the
  // claim still stands. Read absent-by-id alone, a still-standing blocker
  // mints a closure every round of its life, in the very body that
  // re-posts it open. So the join ALSO runs on the locator projection the
  // gate-repost dedup uses — over the SAME build the marker stamps, so the
  // record and the mint cannot disagree about what closed, with the SAME
  // write-capped window on both sides: the previous list's titles were
  // sliced to LEDGER_MAX_TITLE at write time (and again at read), so a
  // build-side projection over the uncapped title never meets a previous
  // locator that outruns the cap.
  //
  // 日本語
  // id の同一性ではなくクレームの同一性で: このラウンドが持ち回った id 無しで「再投稿する」クレーム —
  // レポートから再生成されたゲートの Critical、読み戻しが失われたモデルの再投稿 — は構築処理で「新しい」id を
  // 得る（あるいは構築エントリが全く無い）ので、クレームがまだ有効なのに元の id は `postedIds` に無い。
  // id の欠落だけで読むと、有効なままのブロッカーが、生涯の毎ラウンド、それを未解決として再投稿するまさにその
  // 本文でクローズを発行してしまう。そこで結合はゲート再投稿の重複排除が使う「位置（locator）」の射影でも行う —
  // マーカーが刻むのと同じ構築物に対して行うので、記録と発行が何がクローズしたかで食い違うことはなく、両側で
  // 同じ書き込み時の上限の窓を使う: 前リストのタイトルは書き込み時に（読み込み時にも）LEDGER_MAX_TITLE で
  // 切られているので、上限の無いタイトルに対する構築側の射影が、上限を超える前の locator と出会うことはない。
  const standingClaims = new Set(
    (postedLedger?.findings ?? [])
      .map((g) => claimLocator(g.title.slice(0, LEDGER_MAX_TITLE)))
      .filter((k) => k !== ''),
  );
  // The re-post channels — the typed deferral channel and the reroute the
  // floor enforcement feeds into it — carry claims OUTSIDE the build's id
  // space, and their join is an ID join, never a text projection: four
  // review rounds each patched a hand-rolled projection here, and each
  // generation of fixes grew the next defect (R4-1: a moved-path re-file,
  // a dash-less collapsed body, a Suggestion-severity re-voice — three
  // entrances one probe round named, in a space of re-post shapes that
  // cannot be enumerated and closed one entrance at a time). An entry
  // whose title BEARS the original id proves which claim it re-posts —
  // severity, path, and wording are all irrelevant to that readback; an
  // entry that bears none proves nothing — it may carry ANY vanished
  // claim — so the round fails closed and mints no closure at all: the
  // same honesty leg the mint applies to a PARTIAL previous list, one
  // element the round cannot account for suppressing the whole inference.
  // The cost is a true closure withheld beside an id-less re-post; the
  // opposite error is a fabricated lineage the sentinel fires one round
  // later. Parse ONLY where the build above already parsed the same
  // channel — a null build returned before any parse, so this adds no
  // throw the round did not already have.
  //
  // 日本語
  // 再投稿の経路 — 型付きの先送り経路と、下限強制がそこに流し込む付け替え — は構築処理の id 空間の「外」に
  // クレームを持ち、その結合はテキストの射影ではなく id による結合である: 4 回のレビューラウンドがそれぞれ
  // ここで手作りの射影を修正し、修正の世代ごとに次の欠陥が生まれた（R4-1: 移動したパスでの再起票、ダッシュの
  // 無い潰された本文、Suggestion の重大度での言い直し — 1 回のプローブのラウンドが名指した 3 つの入口で、
  // 再投稿の形の空間は列挙して 1 つずつ閉じることができない）。タイトルが元の id を「持つ」エントリは、
  // どのクレームを再投稿するかを証明する — 重大度・パス・言い回しはその読み戻しに無関係。何も持たない
  // エントリは何も証明しない — 消えたクレームの「どれでも」運びうる — ので、ラウンドはフェイルクローズし、
  // クローズを一切発行しない: 発行が部分的な前リストに適用するのと同じ誠実さの条件で、ラウンドが説明できない
  // 要素 1 つが推論全体を抑止する。代償は id 無しの再投稿の横で本当のクローズが保留されること。逆の誤りは、
  // 番兵（sentinel）が 1 ラウンド後に発火する捏造された系譜である。上の構築処理がすでに同じ経路を解析した場合に
  // だけ解析する — null の構築処理はどの解析よりも前に戻っているので、これがラウンドにもともと無かった例外を
  // 増やすことはない。
  const repostEntries = [
    ...(postedLedger === null
      ? []
      : toDeferredEntries(input.deferredSuggestions)),
    ...reroute.entries,
  ];
  const repostedIds = new Set<string>();
  let repostUnidentified = false;
  for (const e of repostEntries) {
    // Through the head-slot tokeniser's own id read — the same read the
    // contradiction gate applies to this channel: an entry whose title
    // leads with the axis tags before its id still names the claim it
    // re-posts (#10291), and so does one leading with a SOURCE tag
    // (`[probe] R1-1: …`) — the anchored read over `.stripped` kept the
    // source tag at position 0 and read no id there (#9940 review,
    // round 15).
    //
    // 日本語
    // 先頭スロットのトークナイザー自身の id 読み取りを通す — 矛盾ゲートがこの経路に適用するのと同じ読み取り:
    // タイトルが id の前に軸タグで始まるエントリも再投稿するクレームを名指している（#10291）し、ソースタグで
    // 始まるもの（`[probe] R1-1: …`）も同様 — `.stripped` に対するアンカー付きの読み取りはソースタグを位置 0 に
    // 残し、そこで id を読まなかった（#9940 のレビュー、ラウンド 15）。
    const carried = readClaimHead(e.title).id;
    // The same membership test `isCarry` applies in the build: an id the
    // complete previous list never held is a stray — a renumbered or
    // re-minted token, not a carry — and reading it as one would shield a
    // claim the entry does not name while the claim it actually re-posts
    // mints a closure. Over a partial list the mint is already silent, so
    // the verdict this leg reaches there is inert.
    //
    // 日本語
    // 構築処理で `isCarry` が適用するのと同じ所属テスト: 完全な前リストが一度も持たなかった id は迷子 —
    // 番号を振り直したか発行し直したトークンで、持ち回りではない — であり、それを持ち回りと読むと、エントリが
    // 名指していないクレームを守る一方、実際に再投稿しているクレームがクローズを発行してしまう。部分的な
    // リストでは発行はすでに沈黙しているので、この条件がそこで出す判定は効果を持たない。
    if (carried === undefined || !carriedWorkList.ids.has(carried))
      repostUnidentified = true;
    else repostedIds.add(carried);
  }
  const closuresThisRound: LedgerClosure[] =
    carriedWorkList.complete &&
    postedLedger !== null &&
    !(prevFacts.foreign === true && prevFacts.merged !== true) &&
    prevFacts.anonymousAdoption !== true &&
    !repostUnidentified
      ? prevFacts.findings
          .filter(
            (f) =>
              f.sev === 'C' &&
              !postedIds.has(f.id) &&
              !repostedIds.has(f.id) &&
              !standingClaims.has(claimLocator(f.title)),
          )
          .map((f) => ({ r: postedLedger.round, id: f.id, f: f.file }))
      : [];
  // Is the loop settling? Measured from facts this round already holds — the
  // previous work list and volume from the side file, this round's drafts —
  // and rendered as an observation. It changes nothing about what the round
  // posts: no finding is withheld, no verdict capped. A round that looks
  // healthy produces no diagnosis at all rather than an empty section.
  //
  // The INPUTS travel; the diagnosis is composed inside `composeReviewBody`,
  // beside the `postedInline` the marker and the terminal VOLUME line are
  // taken from. Composed here it would be a second derivation of the same
  // number — equal today, and free to drift the moment either derivation is
  // edited, leaving one posted body stating two volumes for one round.
  //
  // 日本語
  // ループは収束しつつあるか？ このラウンドがすでに持つ事実 — サイドファイルからの前の作業リストと量、
  // このラウンドの起草 — から測り、観察として描画する。ラウンドが投稿するものは何も変えない: 指摘は
  // 保留されず、判定も上限で抑えられない。健全に見えるラウンドは、空のセクションではなく診断そのものを出さない。
  //
  // 「入力」を渡し、診断は `composeReviewBody` の中で、マーカーと端末の VOLUME 行の元になる `postedInline`
  // の横で組み立てる。ここで組み立てると同じ数の 2 つ目の導出になる — 今日は等しくても、どちらかの導出が
  // 編集された瞬間にずれうるし、そうなると一つの投稿本文が一つのラウンドについて 2 つの量を述べることになる。
  const result = composeReviewBody(
    effective,
    cliVersion,
    attribution,
    prevRound,
    prevFacts.src0,
    reroute,
    {
      prev: prevForConvergence,
      // The chain's two closure generations and its new side, all from the
      // one build above — the marker stamps exactly these closures, so the
      // note and the record cannot disagree.
      //
      // 日本語
      // チェーンの 2 世代のクローズとその新しい側。すべて上の一つの構築物から取る — マーカーはちょうどこれらの
      // クローズを刻むので、注記と記録が食い違うことはない。
      closuresThisRound,
      repostUnidentified,
      ...(postedLedger === null
        ? {}
        : { thisRoundFindings: postedLedger.findings }),
      // Read from the same input `floorEnforcedReroute` just acted on, through
      // the one predicate both share — so the advice cannot recommend a floor
      // the enforcement above already applied, nor name it a way the
      // enforcement note in the same body contradicts.
      //
      // 日本語
      // `floorEnforcedReroute` がちょうど作用したのと同じ入力から、両者が共有する一つの述語を通して読む —
      // これにより助言は、上の強制がすでに適用した下限を勧めることも、同じ本文の強制の注記と矛盾する形で
      // それを名指すこともない。
      floor: floorKind === undefined ? ('o' as const) : ('c' as const),
      ...(floorKind === undefined ? {} : { criticalFloorKind: floorKind }),
      floorEnforcementEngaged: floorInEffect,
      planOnlyFloorLicence,
      // The streak the trigger just resolved, so the deferral header can
      // say WHY the floor engaged ahead of the round-6 schedule.
      //
      // 日本語
      // トリガーがちょうど解決した streak。先送りの見出しが、なぜラウンド 6 の予定より早く下限が発動したかを言えるように渡す。
      flatRounds,
    },
    nonConvergence,
  );
  // The ledger marker rides the body THIS function returns, because this — not
  // the CLI handler — is what `submit` calls and posts. Appending it in the
  // handler left the feature inert end to end: the marker reached only the
  // composed JSON on disk, which nothing in the posting path reads, so no
  // posted review ever carried one and every round recovered `null`.
  // It reads the EFFECTIVE input: a floor-enforced Suggestion left the
  // posting set, and the work list holds only findings the review posts —
  // the same semantics as a model-side deferral.
  // Absent means "not recorded", never "proven" — fail closed, as the field's
  // own contract says. This module always sets it, so the fallback is for a
  // result assembled elsewhere.
  // The volume this round puts on the PR: the posting set AFTER floor
  // enforcement removed what it moved, because that is what `submit` sends
  // and therefore what the next round will see on the pull request. Taken
  // from the body composer's own result rather than re-derived here — one
  // count, one origin, so the marker and the reported number cannot drift
  // apart under a later edit to either.
  //
  // 日本語
  // 台帳マーカーは「この」関数が返す本文に付ける。`submit` が呼んで投稿するのは CLI ハンドラーではなく
  // これだからである。ハンドラーで付け足していたときは機能が端から端まで無効だった: マーカーはディスク上の
  // 組み立て済み JSON にしか届かず、投稿経路の誰もそれを読まないので、投稿されたレビューがマーカーを持つ
  // ことはなく、毎ラウンド `null` を復元していた。
  // 「実効（EFFECTIVE）」入力を読む: 下限強制された Suggestion は投稿集合を離れており、作業リストはレビューが
  // 投稿する指摘だけを持つ — モデル側の先送りと同じ意味論。
  // 欠落は「記録されていない」を意味し、決して「証明済み」ではない — フィールド自身の約束どおりフェイル
  // クローズする。このモジュールは常にそれを設定するので、代替値は他の場所で組み立てられた結果のためのもの。
  // このラウンドが PR に載せる量: 下限強制が移したものを取り除いた「後」の投稿集合。それが `submit` が送る
  // ものであり、したがって次のラウンドが PR 上で見るものだからである。ここで導出し直すのではなく本文組み立て
  // 処理自身の結果から取る — 件数は一つ、出所も一つなので、どちらかを後で編集してもマーカーと報告される
  // 数がずれることはない。
  const postedInline = result.postedInline;
  const { marker, draftedIds, mintedIds } = ledgerMarkerFor(
    effective,
    result.cappedBy,
    result.scopeUnproven ?? true,
    result.dimensionGapsAreDepthOnly ?? false,
    attribution,
    runtimeModelId,
    prevFacts.src0,
    postedInline,
    result.postedFresh,
    prevFacts.posted,
    floorKind,
    postedLedger,
    closuresThisRound,
    churnRounds,
    flatRounds,
    result.recommendations,
  );
  // `postedInline` came out of the body composer on the same input, so only
  // the predecessor's volume — which only this scope read — is added here.
  //
  // 日本語
  // `postedInline` は同じ入力に対する本文組み立て処理から出てきたので、ここで足すのは前ラウンドの量 —
  // このスコープだけが読んだもの — だけ。
  const withVolume: ComposeReviewResult = {
    ...result,
    ...(prevFacts.posted === undefined
      ? {}
      : { prevPostedInline: prevFacts.posted }),
  };
  return marker
    ? {
        ...withVolume,
        draftedIds,
        mintedIds,
        body: `${withVolume.body}\n\n${marker}`,
        // The variant posts in the body's place, so it carries the marker
        // the same way.
        //
        // 日本語
        // この変種は本文の代わりに投稿されるので、同じようにマーカーを持たせる。
        ...(withVolume.bodyWithoutInlineClause === undefined
          ? {}
          : {
              bodyWithoutInlineClause: `${withVolume.bodyWithoutInlineClause}\n\n${marker}`,
            }),
      }
    : withVolume;
}

/** A boundary-counted seam, reduced by what the reroute moved — see above. （境界が数えた継ぎ目の件数から、付け替えで移した分を差し引く — 上の説明を参照） */
function adjustedSeam(
  key: 'criticalsInline' | 'suggestionsInline',
  seam: unknown,
  moved: number,
): Partial<Pick<ComposeReviewInput, typeof key>> {
  const counted =
    typeof seam === 'number'
      ? seam
      : Array.isArray(seam)
        ? seam.length
        : undefined;
  return counted === undefined || moved === 0
    ? {}
    : { [key]: Math.max(0, counted - moved) };
}

/**
 * The smallest round the churn ratio is allowed to speak for.
 *
 * A ratio over two or three findings is not a trend, it is rounding: one
 * fix-induced finding out of two clears any percentage bar worth setting, and
 * a review that blocked a pull request on that would be filing its
 * non-convergence claim off noise. Four is the point where the bar below
 * requires at least two independent fix-induced findings to trip, which is
 * the weakest statement that is still a statement.
 *
 * 日本語
 * churn 比率が意見を述べてよい最小のラウンド（初出指摘の数）。
 *
 * 2〜3 件の指摘に対する比率は傾向ではなく端数である: 2 件中 1 件が修正起因なら、設定に値するどんな
 * パーセンテージの基準も超えてしまい、それで PR をブロックするレビューは、ノイズに基づいて非収束の主張を
 * 起票していることになる。4 は、下の基準を超えるのに少なくとも 2 件の独立した修正起因の指摘が必要になる
 * 点であり、それでもまだ主張と言える最も弱い主張である。
 */
export const CHURN_MIN_FRESH = 4;

/**
 * How many rounds counted against the churn bar are needed before the finding
 * is filed.
 *
 * One round above the bar is an ordinary re-review: the fix round touched the
 * code, so of course this round's findings are on it, and the measured
 * baseline for that is roughly a third. Two counted rounds is the shortest
 * window in which "each round is reviewing the last round's answer to it" is
 * an observation rather than a single step — the same argument `prevPosted`
 * makes for the volume trend.
 *
 * 日本語
 * 指摘を起票するまでに必要な、churn 基準に対して数えられたラウンド数。
 *
 * 基準超えが 1 ラウンドだけなのは普通の再レビューである: 修正ラウンドがコードに触れたのだから、このラウンドの
 * 指摘がそこにあるのは当然で、その測定された基準線はおよそ 3 分の 1。数えられたラウンドが 2 つあるのが、
 * 「各ラウンドが前ラウンドの回答をレビューしている」が 1 ステップではなく観察になる最短の窓である —
 * `prevPosted` が量の傾向について行うのと同じ議論。
 */
export const CHURN_STREAK_TO_FILE = 2;

// The flat-trend bar lives in `lib/posture.ts` beside the round schedule:
// the capture command's plan-time posture prediction (#10104) reads the same
// two constants this resolution does, so the two cannot drift.
//
// 日本語
// 平坦傾向の基準は `lib/posture.ts` のラウンド予定の横にある: キャプチャコマンドの計画時の姿勢予測
// （#10104）が、この解決処理と同じ 2 つの定数を読むので、両者がずれることはない。

/**
 * This round's census, or null when it cannot be read as one.
 *
 * Refuses a numerator larger than its denominator outright: `induced` counts
 * a SUBSET of `fresh`, so `induced > fresh` is not a large ratio, it is a
 * census that cannot be true — and the failing direction for a state field
 * this module did not compute is to decide nothing with it.
 *
 * 日本語
 * このラウンドの集計。集計として読めなければ null。
 *
 * 分子が分母より大きいものは即座に拒否する: `induced` は `fresh` の「部分集合」を数えるので、
 * `induced > fresh` は大きな比率ではなく、真でありえない集計である — このモジュールが計算していない
 * 状態フィールドについての失敗の方向は、それで何も決めないことである。
 */
export function churnCensusOf(
  raw: { fresh?: unknown; induced?: unknown } | undefined,
): { fresh: number; induced: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const fresh = volumeOf(raw.fresh);
  const induced = volumeOf(raw.induced);
  if (fresh === undefined || induced === undefined) return null;
  if (induced > fresh) return null;
  return { fresh, induced };
}

/**
 * Is this round above the churn bar? Half or more of its first-appearing
 * findings attributed by the fix-induced rule to the previous round's fixes
 * — the ATTRIBUTED count, not findings on newly pushed lines.
 *
 * Half, not the measured third: the third IS the baseline — the rate an
 * ordinary, healthy re-review runs at — and a bar set at the baseline fires
 * on every pull request that ever gets a second round. The claim this arms
 * is that at least half the round's first-appearing findings were work the
 * previous round created — below that, the round is still mostly reviewing
 * the change itself.
 *
 * Integer arithmetic on purpose (`induced * 2 >= fresh`): a float ratio
 * compared against 0.5 puts the bar's behaviour at 5/10 at the mercy of
 * binary rounding, and this one decides whether a pull request is blocked.
 *
 * 日本語
 * このラウンドは churn 基準を超えているか？ 初出の指摘の半分以上が、fix-induced 規則によって前ラウンドの
 * 修正に帰属させられている — 「帰属させた」件数であって、新たにプッシュされた行上の指摘ではない。
 *
 * 測定された 3 分の 1 ではなく半分: 3 分の 1「こそ」基準線 — 普通の健全な再レビューの割合 — であり、
 * 基準線に基準を置くと、2 ラウンド目に入ったすべての PR で発火する。これが作動させる主張は、ラウンドの
 * 初出指摘の少なくとも半分が前ラウンドが生み出した仕事だった、というもの — それ未満なら、ラウンドは
 * まだ主に変更そのものをレビューしている。
 *
 * 意図的に整数演算（`induced * 2 >= fresh`）: 0.5 と比較する浮動小数点の比率は、5/10 での基準の挙動を
 * 二進数の丸めに委ねてしまうし、これは PR をブロックするかどうかを決めるものだからである。
 */
export function aboveChurnBar(
  census: { fresh: number; induced: number } | null,
): boolean {
  if (!census) return false;
  if (census.fresh < CHURN_MIN_FRESH) return false;
  return census.induced * 2 >= census.fresh;
}

/**
 * The body Critical a non-converging round files.
 *
 * Deliberately not anchored: the claim is about the pull request, not about a
 * line, and hanging it on whichever file happened to churn most would invite
 * a fix at that line for a defect that is not there.
 *
 * **It counts DEFECTS, and it must not borrow the posting trend's words.**
 * The same body carries the convergence diagnosis, which counts inline
 * comments POSTED for the first time — and the two numbers legitimately
 * differ: this count takes every finding the round newly identified, the
 * trend only those that reached the pull request as a first-time comment, so
 * a round can newly identify six defects while posting fewer than six
 * first-time comments (some ride body Criticals, some deferrals). Both
 * readings are right; what broke was the vocabulary, when this sentence said
 * "findings first filed" beside the diagnosis's "reported for the first
 * time" and one body published two numbers under one phrase. Hence "defects
 * … newly identified" — distinct words for a distinct quantity.
 *
 * Do NOT "reconcile" the two by changing either count WHOLESALE. Excluding
 * carried-id re-reports from `fresh` would put `induced` outside it and
 * every such census would be refused as impossible; and reading a carried id
 * as first-time work by inference would tell the volume trend that every
 * re-assertion of a standing finding is new work, which is the reading
 * `isFreshDraft` exists to refuse.
 *
 * What DID change (#9674) is narrower than either, and is not an inference:
 * a fix-induced re-report is MARKED as such in the comment body, and the
 * trend counts a marked one as first-time. That is a distinction the round
 * asserts, not one the id implies — an unmarked carried id is still a
 * re-post to the trend, exactly as before. The divergence between the two
 * counts is still the design; only the false premise that a carried id can
 * mean just one thing is gone.
 *
 * 日本語
 * 非収束のラウンドが起票する本文 Critical。
 *
 * 意図的にアンカーしない: 主張は行ではなく PR についてのものであり、たまたま最も churn したファイルに
 * 掛けると、そこには無い欠陥のためにその行での修正を招いてしまう。
 *
 * **これは「欠陥（DEFECTS）」を数えるものであり、投稿傾向の言葉を借りてはならない。** 同じ本文は収束の
 * 診断も持ち、そちらは初めて「投稿された」インラインコメントを数える — そして 2 つの数は正当に異なる:
 * こちらはラウンドが新たに特定したすべての指摘を数え、傾向は初出コメントとして PR に届いたものだけを数える
 * ので、ラウンドは 6 件の欠陥を新たに特定しつつ、初出コメントは 6 件未満しか投稿しないことがある（一部は
 * 本文 Critical に、一部は先送りに乗る）。どちらの読みも正しい。壊れたのは語彙で、この文が診断の
 * 「初めて報告された」の横で「初めて起票された指摘」と言い、一つの本文が一つの句の下で 2 つの数を公開した
 * ときだった。だから「欠陥 … 新たに特定」 — 別の量には別の語を使う。
 *
 * どちらかの件数を「丸ごと」変えて 2 つを「調停」してはならない。持ち回った id の再報告を `fresh` から除外
 * すると `induced` がその外に出て、そのような集計はすべてありえないとして拒否される。そして持ち回った id を
 * 推論で初出の仕事と読むと、量の傾向に「有効な指摘の再主張はすべて新しい仕事だ」と伝えることになり、
 * それは `isFreshDraft` が拒否するために存在する読みである。
 *
 * 実際に変わったこと（#9674）はどちらよりも狭く、推論ではない: 修正起因の再報告はコメント本文でそうと
 * 「印付け」され、傾向は印付きのものを初出として数える。それはラウンドが主張する区別であって、id が含意する
 * ものではない — 印の無い持ち回り id は、以前とまったく同じく傾向にとっては再投稿である。2 つの件数の
 * 食い違いは引き続き設計どおり。なくなったのは「持ち回った id は一つのことしか意味しえない」という誤った前提だけである。
 */
export function nonConvergenceCritical(
  census: { fresh: number; induced: number },
  streak: number,
  thisRound: number,
): string {
  return (
    `This pull request is not converging. Of the ${census.fresh} defects ` +
    `round ${thisRound} newly identified, ${census.induced} were introduced ` +
    `by the previous round's fixes for this review's own findings — the ` +
    `${streak}${ordinalSuffix(streak)} round counted against the churn bar ` +
    `(rounds that could not measure carry the count rather than reset it), ` +
    `and in every counted round at least half of its newly identified ` +
    `defects were introduced by the previous round's fixes. Filing more ` +
    `findings will not close this: split the change into separately ` +
    `reviewable pieces, or ` +
    `reconsider the approach under review, and re-request review after. ` +
    `(Counted by the review from its own ledger and diff; it blocks so the ` +
    `decision is a person's.)`
  );
}

// 【補足】英語の序数接尾辞（1st, 2nd, 3rd, 11th〜13th は th）を返す。
function ordinalSuffix(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return 'th';
  switch (n % 10) {
    case 1:
      return 'st';
    case 2:
      return 'nd';
    case 3:
      return 'rd';
    default:
      return 'th';
  }
}

/**
 * Nothing recovered: round 1, no volume to compare against, no work list to
 * find recurrence in, and therefore no evidence to qualify. Named once so the
 * three ways this read gives up cannot drift apart as fields are added.
 *
 * 日本語
 * 何も復元できなかった状態: ラウンド 1、比較する量も、再発を探す作業リストも無く、したがって裏付ける証拠も
 * 無い。この読み取りが諦める 3 通りの経路が、フィールドが増えてもずれないよう一度だけ名前を付ける。
 */
const EMPTY_PREV_FACTS = {
  round: 0,
  src0: 0,
  churnRounds: 0,
  flatRounds: 0,
  findings: [] as LedgerFinding[],
  closed: [] as LedgerClosure[],
  truncated: false,
  foreign: false,
  merged: false,
  anonymousAdoption: false,
  anchored: false,
};

/**
 * The previous posted round's number, its approach baseline AND its posting
 * volume, recovered from the side file `pr-context` wrote — never from the
 * model.
 *
 * The round is 0 when the plan names no PR or no previous round was
 * recovered: this is round 1. It is shared by the marker (which stamps
 * `Math.min(prevRound + 1, LEDGER_MAX_ROUND)`), the deferred-suggestions
 * clause (which names the round the posture engaged on, clamped
 * identically), and the approach signal, so none of the three can disagree
 * about which round this is — at the cap included, where an unclamped
 * `prevRound + 1` on either side would name round 10001 beside a
 * round-10000 marker.
 *
 * Three facts, one read, on purpose: reading the file twice would let a
 * mid-compose rewrite pair round N's number with round N+1's baseline or
 * volume in a single marker. They degrade independently — the side file is
 * a best-effort recovery, and a round with no volume recorded (every round
 * before the field shipped) is not a round that posted nothing.
 *
 * `src0` is 0 on every failure path — see `Ledger.src0`. A force-push or an
 * account switch that loses the side file therefore reads as round 1 and
 * disarms the approach signal rather than misreporting it. That direction is
 * deliberate: the signal is advisory, so its failure mode should be silence.
 *
 * `runtimeModelId` is the identity this round runs under. A GRAFTED anchor
 * (the side file carries `anchorFromRound` — `pr-context` carried it
 * forward from an earlier own marker because the previous round closed
 * without one) is usable only when THIS round could actually scope to it:
 * the same-model contract must hold (when the certifier mismatches, Step
 * 1's gate refuses), and the re-run the graft licensed must not have been
 * refused by the fetch or resolved to the head (the plan's recorded
 * `incremental` outcome). When either leg fails, the round re-reads the
 * full diff and the chain is still broken, and the self-check below must
 * still say so.
 *
 * 日本語
 * 前回投稿されたラウンドの番号・アプローチの基準線・投稿量を、`pr-context` が書いたサイドファイルから
 * 復元する — モデルからは決して取らない。
 *
 * 計画が PR を名指さない、または前ラウンドを復元できなかった場合、ラウンドは 0: これがラウンド 1 である。
 * この値はマーカー（`Math.min(prevRound + 1, LEDGER_MAX_ROUND)` を刻む）、先送り提案の節（姿勢が発動した
 * ラウンドを名指し、同様にクランプする）、アプローチ信号で共有されるので、3 者がどのラウンドかで食い違う
 * ことはない — 上限でも同様で、どちらかの側でクランプしない `prevRound + 1` を使うと、ラウンド 10000 の
 * マーカーの横でラウンド 10001 を名指してしまう。
 *
 * 3 つの事実を 1 回で読むのは意図的: ファイルを 2 回読むと、compose 途中での書き換えにより、一つの
 * マーカーの中でラウンド N の番号とラウンド N+1 の基準線や量が組になってしまいうる。3 つは独立に劣化する
 * — サイドファイルはベストエフォートの復元であり、量が記録されていないラウンド（このフィールドが出荷
 * される前のすべてのラウンド）は、何も投稿しなかったラウンドではない。
 *
 * `src0` はすべての失敗経路で 0 — `Ledger.src0` を参照。したがって、サイドファイルを失う force-push や
 * アカウント切り替えはラウンド 1 と読まれ、アプローチ信号を誤報告するのではなく無効化する。この方向は
 * 意図的: 信号は助言なので、その失敗モードは沈黙であるべきだ。
 *
 * `runtimeModelId` はこのラウンドが実行されている識別子。「接ぎ木された（GRAFTED）」アンカー（サイド
 * ファイルが `anchorFromRound` を持つ — 前ラウンドがアンカー無しで閉じたため、`pr-context` が以前の自分の
 * マーカーから持ち越した）は、「この」ラウンドが実際にそこへスコープを絞れる場合にのみ使える: 同一モデルの
 * 約束が成り立たなければならず（認証者が一致しなければ Step 1 のゲートが拒否する）、接ぎ木が許可した再実行が
 * 取得処理に拒否されたり HEAD に解決されたりしていてはならない（計画に記録された `incremental` の結果）。
 * どちらかが満たされなければ、ラウンドは差分全体を読み直し、チェーンは壊れたままで、下の自己チェックは
 * 引き続きそう言わなければならない。
 * 【補足】サイドファイルは `qwen-review-pr-<n>-prev-ledger.json`（計画ファイルと同じディレクトリ）。
 * 前ラウンドが投稿済みレビューの本文（review body）に埋め込んだ台帳マーカーを pr-context が回収して書き出したもので、改ざんされうる
 * 「信頼できない入力」として、ここで全フィールドを再検証・クランプしている。
 */
function prevLedgerFacts(
  planPath: string | undefined,
  runtimeModelId?: string,
): {
  round: number;
  src0: number;
  posted?: number;
  /**
   * The previous round's work list, for the recurrence join. Empty when
   * nothing was recovered — which reads as "no recurrence to find", never
   * as "the previous round found nothing".
   *
   * 日本語
   * 前ラウンドの作業リスト。再発の結合に使う。何も復元できなければ空 — それは「探すべき再発が無い」と読み、
   * 決して「前ラウンドが何も見つけなかった」とは読まない。
   */
  findings: LedgerFinding[];
  /**
   * The Criticals the previous round closed — its marker's minted closures,
   * validated through the ledger's own admission test like the findings.
   * Feeds the successor-chain signal (#9905). Empty when nothing was
   * recovered or the marker predates the field — silence, never a guess.
   *
   * 日本語
   * 前ラウンドがクローズした Critical — そのマーカーが発行したクローズで、指摘と同様に台帳自身の受け入れ
   * テストで検証したもの。後継チェーンの信号（#9905）に渡す。何も復元できない、またはマーカーがこのフィールド
   * より古い場合は空 — 沈黙であって、推測ではない。
   */
  closed: LedgerClosure[];
  /** Its marker shed findings to fit the byte budget: the list is partial. （そのマーカーはバイト予算に収めるため指摘を落とした: リストは部分的） */
  truncated: boolean;
  /** It was recovered from a marker this account did not post. （このアカウントが投稿していないマーカーから復元された） */
  foreign: boolean;
  /** That marker was merged over this account's own findings. （そのマーカーはこのアカウント自身の指摘の上にマージされた） */
  merged: boolean;
  /**
   * Its findings were adopted by an ANONYMOUS whole-write — recovery ran
   * with no identity to vouch them, so the closure mint reads the list
   * like a pure-foreign one. Absent on files a pre-telemetry writer made.
   *
   * 日本語
   * その指摘は「匿名の」全体書き込みで採用された — 復元は保証する識別子なしに実行されたので、クローズの発行は
   * このリストを純粋に他者のものと同様に読む。テレメトリ以前の書き手が作ったファイルでは存在しない。
   */
  anonymousAdoption: boolean;
  /** The posting floor it ran under, when its marker recorded one. （それが実行された投稿下限。マーカーが記録していれば） */
  floor?: 'c' | 'o';
  /** How many of its comments were findings reported for the first time. （そのコメントのうち、初めて報告された指摘の数） */
  fresh?: number;
  /**
   * Its churn streak — how many rounds counted against the churn bar, the
   * standing claim the non-convergence rule reads. Zero on every path that
   * names no usable predecessor.
   *
   * 日本語
   * その churn streak — churn 基準に対して数えられたラウンド数で、非収束の規則が読む有効な主張。使える
   * 前ラウンドを名指さないすべての経路でゼロ。
   */
  churnRounds: number;
  /**
   * Its flat-trend streak — how many consecutive rounds the first-time
   * finding rate did not fall, the claim the floor's early trigger reads
   * (#9903). Same zero rule as the churn streak.
   *
   * 日本語
   * その平坦傾向の streak — 初出指摘の割合が下がらなかった連続ラウンド数で、下限の早期トリガーが読む主張
   * （#9903）。churn streak と同じゼロ規則。
   */
  flatRounds: number;
  /**
   * Whether it carried an incremental anchor THIS round can use — a
   * grafted one whose certifier mismatches, or whose recorded re-run this
   * round's fetch refused or resolved to the head, does not count (Step 1
   * cannot scope to it, so the chain is still broken).
   *
   * 日本語
   * 「この」ラウンドが使える増分アンカーを持っていたか — 認証者が一致しない接ぎ木アンカー、または記録された
   * 再実行をこのラウンドの取得処理が拒否した・HEAD に解決したものは数えない（Step 1 がそこへスコープを
   * 絞れないので、チェーンは壊れたまま）。
   */
  anchored: boolean;
} {
  try {
    if (!planPath) return EMPTY_PREV_FACTS;
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as {
      prNumber?: unknown;
      /**
       * This run's incremental ruling, recorded by the `--since` re-run
       * (`fetch-pr`) when one happened; absent when no anchor was passed.
       *
       * 日本語
       * この実行の増分の裁定。`--since` の再実行（`fetch-pr`）があったときに記録される。アンカーが渡されなければ存在しない。
       */
      incremental?: unknown;
    };
    const pr = plan?.prNumber;
    if (!isPositivePrNumber(pr)) return EMPTY_PREV_FACTS;
    const prev = JSON.parse(
      readFileSync(
        join(dirname(planPath), `qwen-review-pr-${pr}-prev-ledger.json`),
        'utf8',
      ),
      // `foreign` is a side-file field, not a marker field: it records how
      // THIS machine obtained the list, which is nothing the marker riding a
      // public body could be trusted to state about itself.
      //
      // 日本語
      // `foreign` はマーカーのフィールドではなくサイドファイルのフィールド: 「この」マシンがリストをどう得たかを
      // 記録するもので、公開された本文に乗るマーカーが自分について述べることを信頼できる類のものではない。
    ) as Ledger & {
      foreign?: unknown;
      merged?: unknown;
      anonymousAdoption?: unknown;
      anchorFromRound?: unknown;
    };
    const round =
      Number.isInteger(prev.round) && prev.round > 0 ? prev.round : 0;
    const src0 =
      Number.isInteger(prev.src0) && (prev.src0 as number) > 0
        ? (prev.src0 as number)
        : 0;
    // Read through the ledger's own volume reader rather than a local
    // restatement: the side file is a JSON `pr-context` wrote, not a marker
    // `parseLedger` already normalised, and a boundary that checked the
    // shape without applying the cap let this round's terminal line and its
    // own marker disagree about the same number.
    //
    // 日本語
    // ここで書き直すのではなく台帳自身の量の読み取り関数を通す: サイドファイルは `pr-context` が書いた JSON で
    // あって、`parseLedger` がすでに正規化したマーカーではない。上限を適用せずに形だけを検査する境界は、
    // このラウンドの端末の行と自身のマーカーが同じ数で食い違うことを許した。
    const posted = volumeOf(prev.posted);
    // The volume travels WITH its round or not at all. A side file carrying
    // a volume but no usable round (partially written, hand-edited) would
    // otherwise attribute it to round 0 — and a round-1 marker would ship
    // `prevPosted` for a round that never existed, against this field's own
    // "absent on round 1" contract.
    // The streak travels with its round for the same reason the volume does:
    // a side file with no usable round is a file this recovery cannot place,
    // and a streak attributed to round 0 would arm the non-convergence rule
    // on a round-1 review that has no predecessor to have churned against.
    // Clamped to the file's own ROUND too, mirroring `parseLedger`'s marker
    // read: the side file is the same untrusted shape arriving by another
    // route — a planted or hand-edited file — and an unclamped streak arms
    // the bar past every round the pull request ever ran, inflating the
    // posted ordinal ("the 10000th round…") after a single counted one.
    //
    // 日本語
    // 量はそのラウンドと「一緒に」移動するか、まったく移動しないか。量を持つが使えるラウンドを持たない
    // サイドファイル（書きかけ、手で編集）は、そうしないとそれをラウンド 0 に帰属させ — ラウンド 1 のマーカーが、
    // 存在しなかったラウンドの `prevPosted` を出荷してしまう。このフィールド自身の「ラウンド 1 では存在しない」
    // という約束に反する。
    // streak も量と同じ理由でラウンドと一緒に移動する: 使えるラウンドの無いサイドファイルは、この復元が位置付け
    // られないファイルであり、ラウンド 0 に帰属させた streak は、churn の相手となる前ラウンドが無いラウンド 1 の
    // レビューで非収束の規則を作動させてしまう。
    // ファイル自身のラウンド数でもクランプする。`parseLedger` のマーカー読み取りと対称: サイドファイルは別経路で
    // 届く同じ信頼できない形 — 仕込まれた、または手で編集されたファイル — であり、クランプしない streak は PR が
    // 実行したどのラウンドよりも先まで基準を作動させ、数えられたラウンド 1 回の後に投稿される序数を水増し
    // してしまう（「10000 回目のラウンド…」）。
    const churnRounds =
      round === 0 ? 0 : Math.min(streakOf(prev.churnRounds) ?? 0, round);
    // Same read, same travel-with-round rule as the churn streak it rides
    // beside — the side file is the same untrusted shape, and an unclamped
    // flat streak would engage the floor off rounds the pull request never
    // ran. Clamped TIGHTER than the churn streak, to the HONEST maximum:
    // the signal that advances it gates on round >= 3, so at round N no
    // honest run carries more than N - 2, and a planted file claiming more
    // names rounds the signal could never have measured — engaging the
    // floor a round ahead of the earliest honest engagement.
    //
    // 日本語
    // churn streak と同じ読み取り、同じ「ラウンドと一緒に移動」規則 — サイドファイルは同じ信頼できない形で、
    // クランプしない平坦 streak は PR が実行していないラウンドに基づいて下限を発動させてしまう。churn streak より
    // 「厳しく」、誠実な場合の最大値にクランプする: それを進める信号はラウンド >= 3 で条件付けされているので、
    // ラウンド N で誠実な実行が持つのは最大 N - 2 であり、それ以上を主張する仕込まれたファイルは、信号が測定
    // しえなかったラウンドを名指している — 最も早い誠実な発動より 1 ラウンド早く下限を発動させてしまう。
    const flatRounds =
      round === 0
        ? 0
        : Math.min(streakOf(prev.flatRounds) ?? 0, Math.max(round - 2, 0));
    // Through the ledger's OWN admission test, not a local restatement of
    // two of its checks. The side file is the same untrusted shape as a
    // marker, arriving by a different route: a file written before the id
    // hardening can still hold an id the marker path now rejects, and
    // `birthRound` trims before matching, so the round would be published
    // verbatim in a body this account posts. Normalised for the same reason
    // — the caps are the serializer's contract and this file is not bound by
    // it, while the other side of the recurrence join IS capped.
    // A `findings` field that is not a list at all leaves this read knowing
    // nothing about what the round held — which is not the same as a round
    // that held nothing. Counted as a complete empty list, every claimed id
    // would read as a stray.
    //
    // 日本語
    // ここで 2 つの検査を書き直すのではなく、台帳「自身の」受け入れテストを通す。サイドファイルはマーカーと
    // 同じ信頼できない形で、別経路で届く: id の強化より前に書かれたファイルは、マーカー経路が今は拒否する id を
    // まだ持ちうるし、`birthRound` は照合前にトリムするので、そのラウンドがこのアカウントの投稿本文にそのまま
    // 公開されてしまう。同じ理由で正規化する — 上限はシリアライザーの約束であり、このファイルはそれに縛られない
    // 一方、再発の結合のもう片側は上限で抑えられている。
    // `findings` フィールドがそもそもリストでない場合、この読み取りはラウンドが何を持っていたかについて何も知らない
    // — それは何も持っていなかったラウンドと同じではない。完全な空リストとして数えると、主張されたすべての id が
    // 迷子と読まれてしまう。
    const listUsable = Array.isArray(prev.findings);
    const rawFindings = listUsable ? prev.findings : [];
    const findings = rawFindings
      .filter((f): f is LedgerFinding => isLedgerFinding(f, round))
      .map(normalizeLedgerFinding);
    // Entries this read's own admission test rejected are findings the next
    // round will never rule on, exactly like the ones the marker's cap shed.
    // Reachable without any tampering: a side file persisted by an older CLI
    // carries ids the whole-shape test now refuses, and
    // `persistRecoveredLedger` keeps that list across anonymous and
    // recovery-threw runs.
    //
    // 日本語
    // この読み取り自身の受け入れテストが拒否したエントリは、マーカーの上限が落としたものとまったく同じく、
    // 次のラウンドが決して裁定しない指摘である。改ざんが無くても到達しうる: 古い CLI が永続化したサイドファイルは、
    // 全体形のテストが今は拒否する id を持ち、`persistRecoveredLedger` はそのリストを匿名の実行や復元が例外を
    // 投げた実行をまたいで保持する。
    const rejected = rawFindings.length - findings.length;
    // A GRAFTED anchor's usability has a second witness beside the
    // same-model gate: what THIS round's fetch recorded about the re-run
    // the graft licensed. A fail-closed winner never posts a sha, so the
    // graft re-derives identically every later round — when the recorded
    // outcome is a refusal (`incremental.effective: false`, e.g.
    // `not-an-ancestor`) or a head-resolution (`upToDate: true`), every
    // later round re-derives the same unusable anchor and re-reads the
    // full diff, so the chain is still broken and the self-check below
    // must keep saying so. An absent outcome keeps the same-model gate as
    // the only witness: no recorded re-run means nothing here can say the
    // graft was unusable.
    //
    // 日本語
    // 接ぎ木アンカーの使用可否には、同一モデルゲートの横に 2 つ目の証人がある: 接ぎ木が許可した再実行について、
    // 「この」ラウンドの取得処理が記録したもの。フェイルクローズした勝者は sha を投稿しないので、接ぎ木はそれ以降の
    // 毎ラウンド同じように再導出される — 記録された結果が拒否（`incremental.effective: false`、例:
    // `not-an-ancestor`）または HEAD への解決（`upToDate: true`）なら、以降の毎ラウンドが同じ使えないアンカーを
    // 再導出して差分全体を読み直すので、チェーンは壊れたままで、下の自己チェックはそう言い続けなければならない。
    // 結果が無ければ同一モデルゲートが唯一の証人のまま: 記録された再実行が無いなら、ここでは接ぎ木が使えなかった
    // とは何も言えない。
    let graftRefusedThisRound = false;
    if (typeof plan.incremental === 'object' && plan.incremental !== null) {
      const inc = plan.incremental as {
        effective?: unknown;
        upToDate?: unknown;
      };
      graftRefusedThisRound = inc.effective === false || inc.upToDate === true;
    }

    // The previous round's minted closures, through the ledger's own
    // admission test on the same route as the findings — the side file is
    // the same untrusted shape arriving by another route, and a closure
    // claiming a round past the file's own is a squat the parser refuses.
    // The count cap binds here as on the two sibling routes (`parseLedger`
    // and the serializer): the caps exist for the hand-edited or planted
    // file, which is bound by no mint, and this route is the one a planted
    // `qwen-review-pr-<n>-prev-ledger.json` arrives by.
    // Travels with the round like the work list does: a file with no
    // usable round is one this read cannot place, and its closures would
    // seed the successor-chain check for a round this read calls 0.
    //
    // 日本語
    // 前ラウンドが発行したクローズを、指摘と同じ経路で台帳自身の受け入れテストに通す — サイドファイルは別経路で
    // 届く同じ信頼できない形であり、ファイル自身のラウンドより先のラウンドを主張するクローズは、パーサーが拒否する
    // 不法占拠である。件数の上限も兄弟の 2 経路（`parseLedger` とシリアライザー）と同様にここで拘束する: 上限は、
    // どの発行にも縛られない手で編集された・仕込まれたファイルのために存在し、仕込まれた
    // `qwen-review-pr-<n>-prev-ledger.json` が届くのはこの経路だからである。
    // 作業リストと同様にラウンドと一緒に移動する: 使えるラウンドの無いファイルはこの読み取りが位置付けられない
    // もので、そのクローズは、この読み取りが 0 と呼ぶラウンドの後継チェーン検査の種になってしまう。
    const closed =
      round === 0 || !Array.isArray(prev.closed)
        ? []
        : prev.closed
            .filter((c): c is LedgerClosure => isLedgerClosure(c, round))
            .slice(-LEDGER_MAX_CLOSED);

    return {
      round,
      src0,
      churnRounds,
      flatRounds,
      ...(posted === undefined || round === 0 ? {} : { posted }),
      // Gated on the round for the same reason the volume is: a work list
      // travels WITH the round that produced it or not at all. A side file
      // whose `round` is missing or unusable (partially written, hand-edited)
      // still parses, and its `R5-2` ids would then seed the recurrence join
      // for a round this read calls 0 — the posted body would cite rounds 5
      // and up beside a marker stamping round 1.
      //
      // 日本語
      // 量と同じ理由でラウンドを条件にする: 作業リストはそれを生んだラウンドと「一緒に」移動するか、まったく
      // 移動しないか。`round` が欠けているか使えないサイドファイル（書きかけ、手で編集）もパースはでき、その
      // `R5-2` のような id は、この読み取りが 0 と呼ぶラウンドの再発の結合の種になってしまう — 投稿本文が、
      // ラウンド 1 を刻むマーカーの横でラウンド 5 以上を引用することになる。
      findings: round === 0 ? [] : findings,
      closed,
      // The marker had to shed findings to fit its byte budget, so what came
      // back is known-incomplete (measured at up to 35 shed per round on the
      // worst PRs this diagnosis speaks to). Carried rather than dropped: the
      // cluster evidence is still the best there is, and the paragraph
      // discloses the undercount instead of presenting a partial list whole.
      //
      // 日本語
      // マーカーはバイト予算に収めるため指摘を落とさざるを得なかったので、戻ってきたものは不完全と分かっている
      // （この診断が対象とする最悪の PR では、1 ラウンドあたり最大 35 件落ちたと測定された）。捨てずに持ち回る:
      // クラスタの証拠はそれでも手に入る最良のものであり、段落は部分的なリストを完全なものとして示すのではなく、
      // 数え漏れを開示する。
      truncated:
        round !== 0 &&
        (!listUsable ||
          rejected > 0 ||
          (typeof prev.dropped === 'number' && prev.dropped > 0)),
      // Whoever posted the marker that won recovery. `pr-context` adopts the
      // highest-round marker on the PR — bounded, but not restricted to this
      // account — so a cited round may be one this account never ran. The
      // rendering says so rather than publishing the citation bare.
      //
      // 日本語
      // 復元で勝ったマーカーを投稿したのが誰か。`pr-context` は PR 上で最も大きいラウンドのマーカーを採用する —
      // 範囲は限られるが、このアカウントに限定されない — ので、引用されたラウンドはこのアカウントが一度も実行して
      // いないものかもしれない。描画はその引用をそのまま公開するのではなく、その旨を述べる。
      foreign: round !== 0 && prev.foreign === true,
      merged: round !== 0 && prev.merged === true,
      // Travels with the findings it qualifies and the round, for the same
      // reason both of those do.
      //
      // 日本語
      // それが修飾する指摘およびラウンドと一緒に移動する。理由はその両者と同じ。
      anonymousAdoption: round !== 0 && prev.anonymousAdoption === true,
      // The previous round's anchor, as a yes/no THIS round can use. Two
      // consecutive withholds are the shape the self-check discloses; the
      // sha itself is Step 1's business, not this read's. A CERTIFIED
      // anchor counts on presence alone. A GRAFTED one (the side file
      // records `anchorFromRound` — carried forward from an earlier own
      // marker because the previous round closed without one) counts only
      // when this round could actually use it: its certifier must match
      // the identity this round runs under (the same-model gate), AND this
      // round's fetch must not have refused it or resolved it to the head
      // (`graftRefusedThisRound`). Either leg failing means the round
      // re-read the full diff and the next round re-derives the same
      // unusable graft, so the chain is still broken and the disclosure
      // must not be silenced by a sha the round cannot use.
      //
      // 日本語
      // 前ラウンドのアンカーを、「この」ラウンドが使えるかどうかの yes/no として。2 回連続の保留は自己チェックが
      // 開示する形であり、sha 自体は Step 1 の領分で、この読み取りの領分ではない。「認証された（CERTIFIED）」
      // アンカーは存在するだけで数える。「接ぎ木された（GRAFTED）」もの（サイドファイルが `anchorFromRound` を
      // 記録 — 前ラウンドがアンカー無しで閉じたため以前の自分のマーカーから持ち越した）は、このラウンドが実際に
      // 使える場合にのみ数える: その認証者がこのラウンドの実行識別子と一致し（同一モデルゲート）、かつこのラウンドの
      // 取得処理がそれを拒否したり HEAD に解決したりしていない（`graftRefusedThisRound`）こと。どちらかが満たされ
      // なければ、ラウンドは差分全体を読み直し、次のラウンドは同じ使えない接ぎ木を再導出するので、チェーンは壊れた
      // ままで、ラウンドが使えない sha によって開示が沈黙させられてはならない。
      anchored:
        round !== 0 &&
        typeof prev.sha === 'string' &&
        prev.sha !== '' &&
        (typeof prev.anchorFromRound !== 'number' ||
          (certifierMatchesRound(
            typeof prev.model === 'string' ? prev.model : undefined,
            runtimeModelId ?? '',
          ) &&
            !graftRefusedThisRound)),
      // Travels with the volume it qualifies, and with the round, for the
      // same reason both of those do.
      //
      // 日本語
      // それが修飾する量およびラウンドと一緒に移動する。理由はその両者と同じ。
      ...(round === 0 ||
      posted === undefined ||
      !(prev.floor === 'c' || prev.floor === 'o')
        ? {}
        : { floor: prev.floor }),
      // Travels with the volume it is a part of, for the same reason.
      // それが一部をなす量と一緒に移動する。理由は同じ。
      // 【補足】`...(() => { ... })()` は即時実行関数（IIFE）の戻り値をスプレッドしている。条件付きでプロパティを足す書き方。
      ...(() => {
        const f =
          round === 0 || posted === undefined
            ? undefined
            : volumeOf(prev.fresh);
        return f === undefined || f > (posted as number) ? {} : { fresh: f };
      })(),
    };
  } catch {
    return EMPTY_PREV_FACTS;
  }
}

/**
 * Does this round withhold the incremental anchor?
 *
 * The ONE statement of that decision. The marker acts on it; the
 * mechanism-health self-check READS it, because two consecutive withholds
 * mean the next round re-reads the whole diff and the round after that —
 * the closed loop measured at 119 minutes and 34M tokens on a PR whose code
 * had not changed a line. A restatement in the self-check would let the
 * disclosure describe a round the marker anchored, or stay silent on one it
 * did not.
 *
 * 日本語
 * このラウンドは増分アンカーを保留するか？
 *
 * その判断を述べる唯一の箇所。マーカーはこれに基づいて動き、仕組みの健全性の自己チェックはこれを「読む」。
 * 2 回連続の保留は、次のラウンドもその次のラウンドも差分全体を読み直すことを意味するからである — コードが
 * 1 行も変わっていない PR で、119 分と 3,400 万トークンと測定された閉ループ。自己チェック内で書き直すと、
 * 開示がマーカーがアンカーしたラウンドを説明したり、アンカーしなかったラウンドで沈黙したりしてしまう。
 * 【補足】「増分アンカー」とは、台帳マーカーに記録する「この sha までは問題なしと確認済み」という印。
 * 次のラウンドはそこからの差分だけをレビューできる。少しでも読み残しの疑いがあれば付けない（フェイルクローズ）。
 */
export function anchorFailsClosed(
  cappedBy: string[],
  scopeUnproven: boolean,
  dimensionGapsAreDepthOnly: boolean,
): boolean {
  return (
    scopeUnproven ||
    !dimensionGapsAreDepthOnly ||
    cappedBy.some((cap) => cap !== 'unreviewed-dimension')
  );
}

/**
 * This round's work list as the marker will stamp it. Extracted from the
 * marker builder so the closure mint and the successor-chain check read the
 * SAME build — a second `buildLedger` call composed beside the first is the
 * drift class the marker's own id space cannot survive (the two reads would
 * disagree the moment either leg's inputs are edited).
 *
 * Null when the review names no PR — exactly the marker's own condition: a
 * local review has no previous round to mint closures against, no marker to
 * carry them, and no script-lint gate to read (its planPath is absent, and
 * the gate demands one).
 *
 * 日本語
 * マーカーが刻む形での、このラウンドの作業リスト。マーカーの構築処理から抽出し、クローズの発行と後継チェーンの
 * 検査が「同じ」構築物を読むようにした — 1 回目の横で組み立てた 2 回目の `buildLedger` 呼び出しは、マーカー
 * 自身の id 空間が耐えられない「ずれ」の類である（どちらかの入力が編集された瞬間に 2 つの読みは食い違う）。
 *
 * レビューが PR を名指さない場合は null — マーカー自身の条件とまったく同じ: ローカルのレビューには、クローズを
 * 発行する相手の前ラウンドも、それを運ぶマーカーも、読むべき script-lint ゲートも無い（planPath が無く、
 * ゲートはそれを必要とする）。
 */
function buildPostedLedger(
  input: ComposeReviewInput,
  round: number,
  carriedWorkList: { ids: ReadonlySet<string>; complete: boolean },
  /** The enforcement reading of the floor — the Critical deferral licence. （下限の強制側の読み — Critical の先送り許可） */
  criticalDeferralLicensed: boolean,
):
  | (Ledger & {
      draftedIds: Array<string | undefined>;
      mintedIds: string[];
    })
  | null {
  const planPath = input.planPath;
  if (planPath === undefined || !planNamesPr(planPath)) return null;
  const split = splitDeferralChannel(
    input.deferredSuggestions,
    criticalDeferralLicensed,
  );
  return buildLedger(
    // Capped by the caller, because the round is the id space and the parser
    // refuses an id from past the cap: an uncapped stamp of prevRound + 1 met
    // the serializer's round clamp at exactly LEDGER_MAX_ROUND and produced a
    // marker whose own parser dropped every finding — invisibly, with the
    // anchor still riding. The recovery path already refuses rounds above the
    // cap, so prevRound can reach it only AT the cap, where staying there
    // loses id uniqueness across those rounds and nothing else — against a
    // counter no real PR approaches.
    //
    // 日本語
    // 呼び出し側が上限で抑える。ラウンドは id 空間であり、パーサーは上限を超えたラウンドの id を拒否するからである:
    // 上限を課さずに prevRound + 1 を刻むと、ちょうど LEDGER_MAX_ROUND でシリアライザーのラウンドのクランプに
    // ぶつかり、自分のパーサーがすべての指摘を落とすマーカーを生み出した — しかもアンカーは付いたまま、目に
    // 見えない形で。復元経路はすでに上限を超えるラウンドを拒否するので、prevRound が上限に達するのは「上限ちょうど」
    // の場合だけで、そこに留まって失うのはそれらのラウンドをまたいだ id の一意性だけ — 現実の PR が近づくことのない
    // カウンターに対してである。
    round,
    (input.draftedComments ?? []) as Array<{
      path?: unknown;
      line?: unknown;
      body?: unknown;
    }>,
    [
      // The same rule the body applied, through the same statement of
      // it: a re-post of a claim the gate regenerates below is dropped
      // here too, or the work-list grows a second entry for one blocker
      // every round.
      //
      // 日本語
      // 本文が適用したのと同じ規則を、同じ記述を通して: 下でゲートが再生成するクレームの再投稿はここでも落とす。
      // さもないと作業リストが毎ラウンド一つのブロッカーについて 2 つ目のエントリを増やしてしまう。
      ...withoutGateReposts(
        ingestEntryList(input.bodyCriticals, 'bodyCriticals'),
        scriptLintGate(planPath, input.lintDiffPath).criticals,
      ),
      // The same split the body performed: a relocated Critical is a
      // posted, counted blocker and must enter the work list — carrying
      // the axes its TYPED entry settled (#10291), a half-classified one
      // included — and a Critical the floor DEFERRED by its axes stays out
      // of it, like any other deferral.
      //
      // 日本語
      // 本文が行ったのと同じ振り分け: 移し替えた Critical は投稿され数えられるブロッカーであり、作業リストに入れ
      // なければならない — 型付きエントリが確定した軸（#10291）を持ち、半分類のものも含む — 一方、下限が軸に
      // よって先送りした Critical は、他の先送りと同様にそこから外す。
      ...split.relocated.map((text, i) => ({
        text,
        direction: split.relocatedEntries[i].direction,
        baseline: split.relocatedEntries[i].baseline,
      })),
      // The gate's Criticals, for the same reason: a gate Critical is a
      // posted, counted blocker too — leaving it out let the next
      // round's persistence half read "no prior Critical" over a round
      // that posted one (#9526).
      //
      // A SECOND invocation, not the body composer's result — the two
      // live in different functions and nothing passes the value across.
      // What makes them agree is that `scriptLintGate` is pure in
      // `planPath`, `lintDiffPath` and its inputs (the plan JSON, the
      // report, the diff) are immutable for the length of one synchronous
      // compose; it is NOT the single-origin discipline `postedInline`
      // gets one line below. So the standing hazard is an edit, not a
      // race: anything that filters, caps, or carves out what the BODY
      // pushes must change this list too, or the posted body and the
      // carried work list stop describing the same round (R4-1).
      //
      // 日本語
      // ゲートの Critical も同じ理由で: ゲートの Critical も投稿され数えられるブロッカーであり — 外すと、次のラウンドの
      // 持続性の半分が、Critical を 1 件投稿したラウンドに対して「前の Critical なし」と読んでしまった（#9526）。
      //
      // 本文組み立て処理の結果ではなく「2 回目」の呼び出し — 両者は別の関数にあり、値を受け渡すものは何も無い。
      // 両者を一致させているのは、`scriptLintGate` が `planPath` について純粋であり、`lintDiffPath` とその入力
      // （計画 JSON、レポート、差分）が 1 回の同期的な compose の間は不変だということ。1 行下の `postedInline` が
      // 受ける「出所は一つ」の規律では「ない」。だから常にある危険は競合ではなく編集である: 本文が push するものを
      // フィルタ・上限・除外する変更は、このリストも変えなければならない。さもないと投稿本文と持ち回る作業リストが
      // 同じラウンドを記述しなくなる（R4-1）。
      ...scriptLintGate(planPath, input.lintDiffPath).criticals,
    ],
    carriedWorkList,
  );
}

/**
 * The next round's marker, or null when this review has no PR to carry one.
 * Round number comes from the side file `pr-context` wrote from the PREVIOUS
 * posted round (+1) — never from the model, never from this input.
 *
 * 日本語
 * 次のラウンドのためのマーカー。このレビューに運ぶべき PR が無ければ null。ラウンド番号は、`pr-context` が
 * 「前回」投稿されたラウンドから書いたサイドファイル（+1）から取る — モデルからも、この入力からも決して取らない。
 */
function ledgerMarkerFor(
  input: ComposeReviewInput,
  cappedBy: string[],
  scopeUnproven: boolean,
  dimensionGapsAreDepthOnly: boolean,
  attribution: boolean,
  runtimeModelId: string | undefined,
  prevSrc0: number,
  postedInline: number,
  freshInline: number,
  prevPostedInline: number | undefined,
  floorKind: CriticalFloorKind | undefined,
  /**
   * This round's work list AS BUILT by the caller — one id space shared
   * with the closure mint and the successor-chain check, never a second
   * build that could disagree with either. Null exactly when this review
   * has no PR to carry a marker — the same condition this function's own
   * `marker: null` return names.
   *
   * 日本語
   * 呼び出し側が「構築したとおりの」このラウンドの作業リスト — クローズの発行と後継チェーンの検査と共有する
   * 一つの id 空間で、どちらとも食い違いうる 2 回目の構築では決してない。このレビューにマーカーを運ぶ PR が
   * 無いときちょうど null — この関数自身の `marker: null` の戻り値が示すのと同じ条件。
   */
  postedLedger:
    | (Ledger & {
        draftedIds: Array<string | undefined>;
        mintedIds: string[];
      })
    | null,
  /**
   * The closures the caller minted over the recovered previous list. The
   * marker carries them so the next round's sentinel reads one generation
   * back (#9905). Advisory data, but NOT like the findings: a closure is
   * the inference "ruled fixed", and a fail-closed round supports no such
   * inference — a vanished id may sit in the territory nobody re-read — so
   * the field rides only when the anchor's own predicate lets the anchor
   * ride, and the serializer's cascade sheds it before the anchor.
   *
   * 日本語
   * 呼び出し側が復元した前リストに対して発行したクローズ。マーカーがそれを運ぶので、次のラウンドの番兵は
   * 1 世代前を読める（#9905）。助言用のデータだが、指摘と同じではない: クローズは「fixed と裁定された」という
   * 推論であり、フェイルクローズしたラウンドはそのような推論を支えない — 消えた id は誰も読み直していない領域に
   * あるかもしれない — ので、このフィールドはアンカー自身の述語がアンカーを許すときにだけ付き、シリアライザーの
   * 段階的削減はアンカーより先にこれを落とす。
   */
  closed: LedgerClosure[],
  churnRounds: number,
  flatRounds: number,
  recommendations: readonly Recommendation[] | undefined,
): {
  marker: string | null;
  draftedIds: Array<string | undefined>;
  mintedIds: string[];
} {
  try {
    if (!input.planPath) {
      return { marker: null, draftedIds: [], mintedIds: [] };
    }
    if (!planNamesPr(input.planPath)) {
      return { marker: null, draftedIds: [], mintedIds: [] };
    }
    if (postedLedger === null) {
      return { marker: null, draftedIds: [], mintedIds: [] };
    }
    const plan = JSON.parse(readFileSync(input.planPath, 'utf8')) as {
      fetchedSha?: unknown;
      srcDiffLines?: unknown;
      fullSrcDiffLines?: unknown;
      incremental?: { effective?: unknown };
      reviewModelId?: unknown;
    };
    // The anchor rides only when this round's SCOPE was clean. An anchor
    // written past unreviewed scope scopes the NEXT round's incremental diff
    // past it, and no later round ever re-covers the gap — so every cap that
    // could mean "part of this diff went unread" withholds it. (A
    // whitespace-only cannot-tell entry cannot reach this point: the
    // renders-nothing gates fail the draft at ingest.) The findings always
    // ride: a
    // fail-closed round's work list is still a work list; it just cannot
    // certify a range.
    //
    // `unreviewed-dimension` is the ONE cap that does not withhold on its own,
    // and even then only when every entry names the build-and-test dimension
    // (`dimensionGapsAreDepthOnly` — the single role that reads no diff). A
    // whiffed lens is recorded in the same field and IS a claim about lines
    // that no machine detector can see, so it withholds like any other doubt.
    // The exception is measured, not theoretical. That cap fires for the
    // orchestrator's `unreviewedDimensions` prose — on this repo, "the
    // integration suite CI skipped did not run locally", which is true of
    // every round because `build-test`'s whole-call budget cannot fit the
    // suites (measured on PR #9113: 4 of 7 suites `notRun`, 50% of the budget
    // spent on one SIGTERM'd suite). The result was a closed loop: an
    // untestable dimension capped the verdict, the cap withheld the anchor,
    // the missing anchor forced the next round to re-review the full diff —
    // 119 minutes and 34M tokens on a PR whose code had not changed a line
    // since the round before (measured, PR #9113 round 2). A dimension nobody
    // could run says nothing about WHICH LINES were read, and the anchor's
    // only claim is about lines. When the machine coverage evidence does show
    // doubt about the reading itself, `scopeUnproven` carries it here and the
    // anchor is withheld exactly as before.
    //
    // 日本語
    // アンカーは、このラウンドの「範囲（SCOPE）」がクリーンだったときにだけ付く。未レビューの範囲を越えて書かれた
    // アンカーは、次のラウンドの増分差分をそこより先にスコープしてしまい、後のどのラウンドもその穴を再びカバー
    // しない — だから「この差分の一部が読まれなかった」を意味しうる上限はすべてアンカーを保留させる。（空白だけの
    // cannot-tell エントリはここまで来られない: 「何も描画しない」ゲートが取り込み時にその起草を落とす。）指摘は
    // 常に付く: フェイルクローズしたラウンドの作業リストも作業リストであり、範囲を認証できないだけである。
    //
    // `unreviewed-dimension` は単独では保留させない「唯一の」上限で、それもすべてのエントリが build-and-test の観点
    // （`dimensionGapsAreDepthOnly` — 差分を読まない唯一の役割）を名指す場合に限る。失敗したレンズも同じフィールドに
    // 記録されるが、それはどの機械的な検出器にも見えない行についての主張なので、他の疑いと同様に保留させる。
    // この例外は理論ではなく測定に基づく。その上限はオーケストレーターの `unreviewedDimensions` の散文 — この
    // リポジトリでは「CI がスキップした統合テストはローカルで実行されなかった」 — で発火し、それは毎ラウンド真で
    // ある。`build-test` の呼び出し全体の予算にはスイートが収まらないからだ（PR #9113 で測定: 7 スイート中 4 つが
    // `notRun`、予算の 50% が SIGTERM された 1 スイートに費やされた）。結果は閉ループだった: テストできない観点が
    // 判定を上限で抑え、上限がアンカーを保留させ、アンカーが無いので次のラウンドは差分全体を再レビューする —
    // 前ラウンドからコードが 1 行も変わっていない PR で 119 分と 3,400 万トークン（測定、PR #9113 ラウンド 2）。
    // 誰も実行できなかった観点は「どの行」が読まれたかについて何も言わず、アンカーの唯一の主張は行についての
    // ものである。機械的なカバレッジの証拠が読むこと自体に疑いを示す場合は、`scopeUnproven` がここに運び、
    // アンカーは以前とまったく同じく保留される。
    const failClosed = anchorFailsClosed(
      cappedBy,
      scopeUnproven,
      dimensionGapsAreDepthOnly,
    );
    const shaCandidate =
      !failClosed && typeof plan.fetchedSha === 'string'
        ? plan.fetchedSha
        : undefined;
    const measured = Number(
      plan.fullSrcDiffLines ??
        (plan.incremental?.effective === true ? 0 : (plan.srcDiffLines ?? 0)),
    );
    const src0 =
      prevSrc0 > 0
        ? prevSrc0
        : Number.isFinite(measured) && measured > 0
          ? Math.round(measured)
          : 0;
    // The anchor's same-model qualifier: "clean up to `sha`" is THIS model's
    // verdict, and Step 1's recovered-anchor gate refuses to scope another
    // model's round to it. The identity is the one the RUNTIME published —
    // the boundaries inject it, and it supersedes the typed id — with the
    // model-written field only as the fallback for runs no session published
    // (and boundary-validated then whenever attribution is on): a review
    // running under one model could otherwise type another's id and certify
    // the range to a model that never reviewed it. Withheld entirely when
    // attribution is off: the setting's contract is "whether the posted
    // review names its model", the marker rides the posted body, and a
    // suppression the footer honours must reach the invisible half too — the
    // anchor then degrades to the skill's absent-model fail-safe. The
    // serializer writes it only beside a sha.
    //
    // 日本語
    // アンカーの同一モデル限定: 「`sha` まではクリーン」は「この」モデルの判定であり、Step 1 の復元アンカーゲートは
    // 別のモデルのラウンドをそこへスコープすることを拒否する。識別子はランタイムが公開したもの — 境界がそれを注入し、
    // 型で書かれた id より優先する — で、モデルが書いたフィールドはどのセッションも公開しなかった実行のための代替に
    // すぎない（その場合、帰属がオンなら境界で検証される）: さもないと、あるモデルで実行中のレビューが別のモデルの
    // id を書いて、レビューしていないモデルに範囲を認証できてしまう。帰属がオフなら完全に保留する: その設定の約束は
    // 「投稿されたレビューがモデル名を出すかどうか」であり、マーカーは投稿本文に乗るので、フッターが守る抑止は
    // 見えない半分にも及ばなければならない — その場合アンカーは、スキルの「モデル不明」のフェイルセーフに劣化する。
    // シリアライザーはこれを sha の横でしか書かない。
    const runtime =
      typeof runtimeModelId === 'string' ? runtimeModelId.trim() : '';
    const declared =
      typeof input.modelId === 'string' ? input.modelId.trim() : '';
    const certifying = runtime !== '' ? runtime : declared;
    // WHO reviewed, not who is posting. The runtime id above tracks the
    // session's CURRENT model, and the documented deferred-post flow —
    // review under A, `/model` to B, "post comments" — sampled B and
    // certified A's range to it, so the next round under B scoped past code
    // B never reviewed. `fetch-pr` stamps the identity the round STARTED
    // under into the plan; when the two disagree, this round cannot say who
    // reviewed the range and certifies nobody: the anchor pair is withheld
    // and the next round re-reviews in full. An absent stamp (a plan written
    // before the field) reads as unknown, not as agreement — but it also
    // cannot prove disagreement, so it keeps today's behaviour rather than
    // withholding every anchor on an older plan.
    //
    // 日本語
    // 「誰がレビューしたか」であって、誰が投稿しているかではない。上のランタイム id はセッションの「現在の」モデルを
    // 追うが、文書化された後から投稿するフロー — A でレビューし、`/model` で B に切り替え、「コメントを投稿」 — は
    // B を採取し、A の範囲を B に認証してしまったので、B の下での次のラウンドは B がレビューしていないコードを越えて
    // スコープした。`fetch-pr` はラウンドが「開始した」ときの識別子を計画に刻む。両者が食い違えば、このラウンドは
    // 誰が範囲をレビューしたか言えず、誰も認証しない: アンカーの組は保留され、次のラウンドは全体を再レビューする。
    // 刻印が無い（このフィールドより前に書かれた計画）場合は一致ではなく不明と読む — だが不一致も証明できないので、
    // 古い計画のすべてのアンカーを保留するのではなく、現在の挙動を保つ。
    const roundStart =
      typeof plan.reviewModelId === 'string' ? plan.reviewModelId.trim() : '';
    // A blank runtime is a MISMATCH once the round carries a stamp, not a
    // reason to skip the check. The recovery side already rules it that way
    // (`certifierMatchesRound` refuses an empty `running` outright), and the
    // asymmetry was load-bearing in the wrong direction: with the runtime
    // channel empty — a deferred `qwen review submit` run from a terminal
    // outside a session shell, which `round-model.ts` documents as reachable
    // in normal operation — `certifying` falls back to `input.modelId`, the
    // model-WRITTEN field these docstrings retire. The marker then certifies
    // the sha to a typed id, and a later round under a matching typed id
    // scopes past code it never reviewed: the regression this PR exists to
    // close, arriving through the one channel left open.
    //
    // A stamped round whose poster cannot be identified is exactly "this
    // round cannot say who reviewed the range", which is what withholding
    // means. An UNSTAMPED round still keeps today's behaviour — see above:
    // it cannot prove disagreement either.
    //
    // 日本語
    // ラウンドに刻印があるなら、空のランタイムは「不一致」であって、検査を飛ばす理由ではない。復元側はすでにそう
    // 裁定しており（`certifierMatchesRound` は空の `running` を即座に拒否する）、非対称性は誤った方向に効いていた:
    // ランタイムの経路が空のとき — セッションのシェル外の端末から実行された後からの `qwen review submit` で、
    // `round-model.ts` が通常運用で到達しうると記録している — `certifying` は `input.modelId`、つまりこれらの
    // docstring が退役させたモデルが「書いた」フィールドに戻ってしまう。するとマーカーは sha を型で書かれた id に
    // 認証し、後で一致する id を書いたラウンドが、レビューしていないコードを越えてスコープする: この PR が閉じる
    // ために存在する退行が、開いたまま残った唯一の経路から到達するのである。
    //
    // 刻印のあるラウンドで投稿者を特定できないのは、まさに「このラウンドは誰が範囲をレビューしたか言えない」であり、
    // それが保留の意味である。刻印の「無い」ラウンドは引き続き現在の挙動を保つ — 上を参照: こちらも不一致を証明できない。
    const identityDrifted =
      roundStart !== '' && (runtime === '' || roundStart !== runtime);
    const model =
      attribution && certifying !== '' && !identityDrifted
        ? certifying
        : undefined;
    return {
      // `serializeLedger` picks the fields it writes; the stamp ids ride
      // the returned ledger object but never the marker.
      //
      // 日本語
      // `serializeLedger` が書くフィールドを選ぶ。刻印用の id は返される台帳オブジェクトに乗るが、マーカーには決して乗らない。
      marker: serializeLedger({
        ...postedLedger,
        // Gated by the SAME predicate the diagnosis applies
        // (composeReviewBody): one shared decision, evaluated once per
        // consumer, over the one set of cap inputs the caller passes both.
        //
        // 日本語
        // 診断（composeReviewBody）が適用するのと「同じ」述語で条件付けする: 一つの共有された判断を、呼び出し側が
        // 両方に渡す一組の上限入力に対して、利用側ごとに一度評価する。
        ...(!failClosed && closed.length > 0 ? { closed } : {}),
        // The pair falls together: a sha with no model reads to the next
        // round as a pre-field marker rather than as "nobody certified this".
        //
        // 日本語
        // この組は一緒に落ちる: モデルの無い sha は、次のラウンドには「誰も認証していない」ではなく、
        // このフィールド以前のマーカーとして読まれてしまうからである。
        ...(shaCandidate && !identityDrifted ? { sha: shaCandidate } : {}),
        ...(model ? { model } : {}),
        // Carry the baseline forward unchanged once one exists; only measure a
        // full-range diff when there is none. Re-measuring every round would let
        // a diff that shrinks rewrite its own baseline and erase the growth it
        // already accumulated.
        //
        // 日本語
        // 基準線が存在すればそのまま持ち越す。範囲全体の差分を測るのは基準線が無いときだけ。毎ラウンド測り直すと、
        // 縮んだ差分が自身の基準線を書き換え、すでに蓄積した増大を消してしまう。
        ...(src0 > 0 ? { src0 } : {}),
        // Volume telemetry: unconditional, unlike everything above it. The
        // anchor pair is withheld whenever the round could not certify its
        // scope, but "how many comments did this round post" stays true on a
        // fail-closed round — and a trend that goes blank exactly when a PR
        // starts capping would be blind on the rounds it exists to describe.
        //
        // 日本語
        // 量のテレメトリ: 上のすべてと違い無条件。アンカーの組はラウンドが範囲を認証できなかったときは常に保留されるが、
        // 「このラウンドが何件のコメントを投稿したか」はフェイルクローズしたラウンドでも真のまま — そして PR が上限に
        // かかり始めたちょうどそのときに空白になる傾向は、それが記述するために存在するラウンドで盲目になってしまう。
        posted: postedInline,
        ...(prevPostedInline === undefined
          ? {}
          : { prevPosted: prevPostedInline }),
        // The posture that volume was produced under. Without it, the next
        // round measures a FLOOR change as loop divergence: the volume under a
        // critical floor and the volume under an open one are not two points
        // on one trend. Decides nothing, sheds with the volume it qualifies.
        // The RESOLVED posture, folded the way every consumer folds it: an
        // ABSENT floor reads as `auto` in the REPORTING reading (a present but
        // unrecognisable one reads as nothing at all — see
        // `criticalFloorKind`), and `auto` resolves determinately from the
        // round number, the context state, and the plan's fix-audit posture
        // record (#10104) — the last is the one that holds the posture
        // through a context-unavailable round, so a stamp reading `c` on a
        // round-3 context-unavailable compose is the record resolving, not a
        // corrupt stamp. The ENFORCEMENT reading folds
        // nothing and fails open on both; the gap between the two is what the
        // mechanism-health check discloses. Recording it only when the state NAMED a floor
        // left the guard blind under the DEFAULT configuration — where the
        // posture genuinely transitions at round 6 and, absent a fix-audit
        // plan record, again on a transient context failure — so a real
        // posture change read as loop divergence,
        // which is the misreading the field exists to prevent. What must not
        // be invented is a posture nobody can derive; this one is derived from
        // the same fold the advice and the enforcement backstop already use.
        //
        // 日本語
        // その量が生み出されたときの姿勢。これが無いと次のラウンドは下限の変化をループの発散として測ってしまう:
        // critical 下限での量とオープン下限での量は、一つの傾向上の 2 点ではない。何も判断せず、修飾する量と一緒に落ちる。
        // 解決「後」の姿勢を、すべての利用側が畳み込むのと同じ方法で畳み込んで記録する: 「無い」下限は報告側の読みでは
        // `auto` と読み（存在するが認識できないものは何も無いと読む — `criticalFloorKind` を参照）、`auto` はラウンド
        // 番号・コンテキストの状態・計画の fix-audit 姿勢記録（#10104）から確定的に解決される — 最後のものは
        // context-unavailable のラウンドを通じて姿勢を保持するものなので、ラウンド 3 の context-unavailable の compose で
        // `c` と読める刻印は記録による解決であって、壊れた刻印ではない。強制側の読みは何も畳み込まず両方でフェイル
        // オープンする。両者の差が、仕組みの健全性チェックが開示するものである。状態が下限を「名指した」ときだけ
        // 記録していたときは、「既定の」設定 — 姿勢が本当にラウンド 6 で遷移し、fix-audit の計画記録が無ければ一時的な
        // コンテキスト取得失敗でもう一度遷移する — でガードが盲目になり、本当の姿勢の変化がループの発散と読まれた。
        // それはこのフィールドが防ぐために存在する誤読である。捏造してはならないのは誰も導出できない姿勢であり、
        // これは助言と強制の安全網がすでに使っているのと同じ畳み込みから導出される。
        floor: floorKind === undefined ? 'o' : 'c',
        // The part of that volume the trend is about — see `Ledger.fresh`. （その量のうち傾向が対象とする部分 — `Ledger.fresh` を参照）
        fresh: freshInline,
        ...(churnRounds > 0 ? { churnRounds } : {}),
        // The floor trigger's streak rides beside the churn streak — same
        // rung, same zero-omission; see the field's own note in `Ledger`.
        //
        // 日本語
        // 下限トリガーの streak は churn streak の横に乗る — 同じ段、同じゼロなら省略。`Ledger` のフィールド自身の注記を参照。
        ...(flatRounds > 0 ? { flatRounds } : {}),
        // The diagnosis's matched codes, off the SAME derivation the posted
        // paragraph and `result.recommendations` render from — one origin, so
        // the codes an outside consumer wires (#10107) and the sentences a
        // human reads cannot describe different rounds. Absent when the round
        // produced no diagnosis, exactly as the result field is.
        //
        // 日本語
        // 診断が一致したコードを、投稿される段落と `result.recommendations` の描画元と「同じ」導出から取る — 出所は
        // 一つなので、外部の利用側が配線するコード（#10107）と人間が読む文が、別々のラウンドを記述することはない。
        // ラウンドが診断を出さなかった場合は、結果のフィールドと同様に存在しない。
        ...(recommendations !== undefined && recommendations.length > 0
          ? { rec: recommendations.map((r) => r.code) }
          : {}),
      }),
      draftedIds: postedLedger.draftedIds,
      mintedIds: postedLedger.mintedIds,
    };
  } catch {
    // A carry-forward convenience, never worth failing the verdict over.
    // 次ラウンドへの持ち越しのための便宜にすぎず、それで判定を失敗させる価値はない。
    return { marker: null, draftedIds: [], mintedIds: [] };
  }
}

// One model-written entry folded onto one line — the shape it renders as,
// and the shape the gates and the render legs must share: a forged footer
// or marker can split across the entry's lines where neither half strips,
// but the collapsed line carries it rejoined. By split/join, not a
// `/\s*\n+\s*/g` replace: that regex backtracks quadratically on a long
// whitespace run with no newline in it, and these entries are model-written
// with no length cap — one such entry stalled a measured probe for seconds
// at 80k characters.
//
// 日本語
// モデルが書いたエントリ 1 件を 1 行に畳んだもの — 描画される形であり、ゲートと描画側が共有しなければならない形:
// 偽造フッターやマーカーはエントリの行をまたいで分割され、どちらの半分も除去されないことがあるが、潰した行では
// それが再結合される。`/\s*\n+\s*/g` の置換ではなく split/join を使う: その正規表現は改行を含まない長い空白の
// 連続に対して二次的にバックトラックし、これらのエントリはモデルが書き長さ上限が無い — 実測のプローブで 8 万
// 文字のエントリ 1 件が数秒止まった。
function collapseEntry(entry: string): string {
  // Trimmed on the one-line shape too: an entry indented four columns
  // renders as code inside its list item, and every id reader takes the
  // id off the trimmed text (#9940 review, round 28).
  // Every line ending, not just LF: `ingestEntryList` normalises `\r\n?`
  // before calling this, but the disclosure channel does not, and a lone
  // interior CR that survived the fold reached the per-line escape as TWO
  // lines — where a backtick on each paired into a span the renderer never
  // forms and the tag between them went out live (#9940 review, round 31
  // reverse audit). `trim()` does not touch an interior CR.
  //
  // 日本語
  // 1 行の形でもトリムする: 4 桁インデントされたエントリはリスト項目内でコードとして描画され、すべての id 読み取りは
  // トリムしたテキストから id を取る（#9940 のレビュー、ラウンド 28）。
  // LF だけでなくすべての改行コード: `ingestEntryList` はこれを呼ぶ前に `\r\n?` を正規化するが、開示の経路は
  // しない。畳み込みを生き残った内部の単独 CR は、行ごとのエスケープに「2 行」として届いた — そこでは各行の
  // バッククォートが組になって、描画器が決して作らないスパンを形成し、その間のタグが生きたまま出ていった
  // （#9940 のレビュー、ラウンド 31 のリバース監査）。`trim()` は内部の CR には触れない。
  return /[\r\n]/.test(entry)
    ? entry
        .split(/\r\n?|\n/)
        .map((seg) => seg.trim())
        .filter((seg) => seg !== '')
        .join(' ')
    : entry.trim();
}

/** A line that is a code-fence delimiter: a ``` or ~~~ run, any info string. （コードフェンスの区切り行: ``` または ~~~ の連続。info 文字列は任意） */
export const ENTRY_FENCE_DELIMITER_RE = /^(?:`{3,}|~{3,})/;

/**
 * A model-written entry list as EVERY consumer sees it: one line per entry,
 * trailing footers gone. Stripped per entry, not on the assembled body:
 * these strings render verbatim as the LAST body part, and a forged footer
 * relocated into one would post directly above the canonical footer — the
 * `$`-anchored regex only sees an entry's end, before the footer is
 * appended. Collapsed ONCE at ingestion, before the gates: the gates, the
 * render legs, and the ledger titles must project ONE shape — line-anchored
 * strips have no power on the raw multi-line form, and a leg reading a
 * different shape once carried a forged-attribution fragment the visible
 * list had stripped. An entry containing a fence-delimiter line is refused
 * instead: the collapse trims each line to a segment, so the delimiter
 * surfaces in the posted one-line shape, where CommonMark reads a line
 * starting ~~~ as an OPENING fence whose info string is the rest of the
 * line — the unclosed fence swallows every later body part. A backtick pair
 * degrades to an inline code span, but a truncated or info-bearing backtick
 * opener breaks the same way; no fence survives the collapse, and a
 * redraft is cheap while the draft is still in hand.
 *
 * 日本語
 * 「すべての」利用側が見る形でのモデルが書いたエントリのリスト: 1 エントリ 1 行、末尾のフッター除去済み。
 * 組み立てた本文ではなくエントリごとに除去する: これらの文字列は本文の「最後」の部品としてそのまま描画され、
 * そこへ移された偽造フッターは正規フッターの真上に投稿されてしまう — `$` アンカーの正規表現は、フッターが
 * 付け足される前のエントリの末尾しか見ない。取り込み時、ゲートの前に「一度だけ」潰す: ゲート・描画側・台帳の
 * タイトルは「一つの」形を射影しなければならない — 行アンカーの除去は生の複数行の形には無力で、異なる形を
 * 読んだ経路が、見える一覧では除去済みだった偽造帰属の断片を運んでしまったことがある。フェンス区切りの行を
 * 含むエントリは代わりに拒否する: 潰す処理は各行をトリムして区切りにするので、区切りが投稿される 1 行の形に
 * 現れ、そこで CommonMark は ~~~ で始まる行を、行の残りを info 文字列とする「開始」フェンスと読む — 閉じない
 * フェンスが後続の本文部品をすべて飲み込む。バッククォートの組はインラインのコードスパンに劣化するが、
 * 切り詰められた・info を持つバッククォートの開始も同様に壊れる。潰した後に生き残るフェンスは無く、起草が
 * まだ手元にあるうちなら書き直しは安い。
 */
function ingestEntryList(value: unknown, field: string): string[] {
  // Line endings normalize to LF on the way in — CommonMark renders a bare
  // `\r` as a line break, and the fence refusal and the collapser below
  // both read lines: a CR-hidden delimiter slipped the refusal, and a
  // CR-folded entry escaped the one-line render.
  //
  // 日本語
  // 改行コードは取り込み時に LF に正規化する — CommonMark は単独の `\r` を改行として描画し、フェンスの拒否も
  // 下の潰す処理も行を読む: CR で隠れた区切りは拒否をすり抜け、CR で折られたエントリは 1 行描画を逃れた。
  const raw = toStringList(value, field).map((entry) =>
    entry.replace(/\r\n?/g, '\n'),
  );
  for (const entry of raw) {
    if (
      entry
        .split('\n')
        .some((line) => ENTRY_FENCE_DELIMITER_RE.test(line.trim()))
    ) {
      throw new Error(
        `compose-review: ${
          field === 'bodyCriticals' ? 'a body Critical' : 'a cannot-tell entry'
        } quotes a code fence its one-line render cannot carry — redraft ` +
          'it quoting the code inline or indented instead',
      );
    }
  }
  // No emptiness filter: an entry that normalizes to nothing must reach
  // the renders-nothing gates and fail the draft, not vanish — see the
  // invariant at the gates below. The collapsed entry is ONE line the
  // channel posts as-is, so it strips as a line: an indented entry is not
  // the code block the multi-line strip would keep a footer inside.
  //
  // 日本語
  // 空のものを取り除くフィルタはかけない: 正規化して何も残らないエントリは、消えるのではなく「何も描画しない」
  // ゲートに届いて起草を失敗させなければならない — 下のゲートの不変条件を参照。潰したエントリは経路がそのまま
  // 投稿する「1 行」なので、行として除去する: インデントされたエントリは、複数行の除去がフッターを中に残すような
  // コードブロックではない。
  return raw.map(collapseEntry).map(stripReviewFooterLine);
}

/**
 * `bodyCriticals` through EVERY refusal compose applies to it: the shape
 * and fence gates of `ingestEntryList`, then the renders-nothing gate.
 * One statement of the field's acceptance, so composeReviewBody and any
 * outside caller read the same table.
 *
 * 日本語
 * compose が適用する「すべての」拒否を通した `bodyCriticals`: `ingestEntryList` の形とフェンスのゲート、
 * 続いて「何も描画しない」ゲート。フィールドの受け入れ条件を一度だけ記述し、composeReviewBody と外部の
 * 呼び出し側が同じ表を読むようにする。
 */
function ingestBodyCriticals(value: unknown): string[] {
  const entries = ingestEntryList(value, 'bodyCriticals');
  // A body Critical that is nothing but scaffolding renders nothing yet
  // would still count toward REQUEST_CHANGES — the inline-comment path
  // refuses this shape at submit's gate; refuse it here too, while the
  // draft is still cheap to fix. The gate checks the shape the render legs
  // post: strip the trailing forged footer BEFORE the emptiness projection
  // (mirroring `submit`'s gate) — otherwise a footer past the strip's caps
  // passes as ballast, the render legs strip it entirely, and a bare-marker
  // entry posts and counts. And it projects through the exit's closure as
  // well (`rendersAsNothingAtExit` says why one projection is not enough).
  //
  // 日本語
  // 足場だけの本文 Critical は何も描画しないのに REQUEST_CHANGES には数えられてしまう — インラインコメントの
  // 経路は submit のゲートでこの形を拒否する。起草がまだ安く直せるうちに、ここでも拒否する。ゲートは描画側が
  // 投稿する形を検査する: 空かどうかの射影の「前に」末尾の偽造フッターを除去する（`submit` のゲートと対称） —
  // さもないと除去の上限を超えたフッターが重しとして通り、描画側がそれを完全に除去して、マーカーだけのエントリが
  // 投稿され数えられてしまう。そして出口の閉包でも射影する（射影 1 つでは足りない理由は `rendersAsNothingAtExit` を参照）。
  for (const entry of entries) {
    if (rendersAsNothingAtExit(entry)) {
      throw new Error(
        'compose-review: a body Critical renders as nothing (marker-only, ' +
          'empty comment, or otherwise invisible) — redraft it with the ' +
          "finding's description",
      );
    }
  }
  return entries;
}

/**
 * `ingestBodyCriticals`'s acceptance as a total function: the ingested
 * entries when compose would take the field, undefined when it would
 * refuse it. A caller OUTSIDE this boundary that merges into the field
 * without owning the refusal — submit's Aone anchor gate — decides "merge
 * or leave for compose" through the SAME acceptance table, so the two
 * reads can never drift.
 *
 * 日本語
 * `ingestBodyCriticals` の受け入れ判定を全域関数にしたもの: compose がそのフィールドを受け入れるなら取り込んだ
 * エントリ、拒否するなら undefined。この境界の「外」で、拒否の責任を持たずにそのフィールドへマージする呼び出し側
 * — submit の Aone アンカーゲート — は、「マージするか compose に任せるか」を「同じ」受け入れ表で決めるので、
 * 2 つの読みがずれることはない。
 */
export function tryIngestBodyCriticals(value: unknown): string[] | undefined {
  try {
    return ingestBodyCriticals(value);
  } catch {
    return undefined;
  }
}

/**
 * The plan's fix-audit posture record (#10104), for the body's round-shape
 * disclosure and the posting floor's fix-audit arm — null on every plan that
 * did not run one. Read defensively: the plan sits behind a model-written
 * path, and a malformed block must silence the disclosure rather than render
 * `undefined` into a posted body.
 *
 * 日本語
 * 計画の fix-audit 姿勢記録（#10104）。本文のラウンドの形の開示と、投稿下限の fix-audit 分岐のためのもの —
 * それを実行しなかったすべての計画では null。防御的に読む: 計画はモデルが書くパスの向こうにあり、不正な
 * ブロックは投稿本文に `undefined` を描画するのではなく開示を沈黙させなければならない。
 */
function fixAuditShapeFacts(planPath: string | undefined): {
  cause: 'explicit' | 'round' | 'flat-trend' | null;
  /** Interaction entries the brief builder would render — one admission. （ブリーフ構築処理が描画するであろう相互作用エントリの数 — 受け入れ条件は一つ） */
  interactionFiles: number;
} | null {
  try {
    if (!planPath) return null;
    const plan = JSON.parse(readFileSync(planPath, 'utf8')) as {
      incremental?: unknown;
    };
    // The SAME admission `isFixAuditRound` applies — one bar, called,
    // not restated: this reader gates the floor arm and the body's
    // disclosure, that one the roster and the tier, and a weaker bar here
    // let a garbled scope run the FULL shape while the floor deferred and
    // the body described a fix-audit round nobody ran.
    //
    // 日本語
    // `isFixAuditRound` が適用するのと「同じ」受け入れ条件 — 書き直さず呼び出す一つの基準: この読み取りは下限の
    // 分岐と本文の開示を条件付けし、あちらはロスターと階層を条件付けする。ここで基準を弱くすると、壊れたスコープが
    // 「完全な」形で実行される一方で、下限は先送りし、本文は誰も実行していない fix-audit ラウンドを説明してしまった。
    if (!isFixAuditRound(plan)) return null;
    const rec = plan.incremental as {
      postureCause?: unknown;
      scope?: unknown;
    };
    const scope = rec.scope;
    const interaction = (scope as { interaction?: unknown }).interaction;
    let interactionFiles = 0;
    if (Array.isArray(interaction)) {
      for (const raw of interaction) {
        // The SAME admission the brief builder applies —
        // `interactionEntryOf`, called, not restated (#10136): an entry the
        // briefs would not render (no path, no surviving edge) counts for
        // nothing here either.
        //
        // 日本語
        // ブリーフ構築処理が適用するのと「同じ」受け入れ条件 — `interactionEntryOf` を書き直さず呼び出す（#10136）:
        // ブリーフが描画しないエントリ（パスが無い、生き残った辺が無い）はここでも何にも数えない。
        if (interactionEntryOf(raw) !== null) interactionFiles += 1;
      }
    }
    const cause =
      rec.postureCause === 'explicit' ||
      rec.postureCause === 'round' ||
      rec.postureCause === 'flat-trend'
        ? rec.postureCause
        : null;
    return { cause, interactionFiles };
  } catch {
    return null;
  }
}

/**
 * The longest `by` a fixed ruling carries — the clause becomes the one-line
 * reply `R<id> fixed by <by>` that `submit` leaves in the thread it
 * resolves, and that channel cannot carry an essay. Sliced, not refused:
 * the ruling itself — the id — is the load-bearing half, and refusing the
 * round over a verbose one would lose it.
 *
 * 日本語
 * fixed 裁定が持つ `by` の最大長 — この節は、`submit` が解決するスレッドに残す 1 行の返信
 * `R<id> fixed by <by>` になり、その経路は長文を運べない。拒否ではなく切り詰める: 裁定そのもの — id — が
 * 重要な半分であり、冗長な `by` を理由にラウンドを拒否するとそれを失ってしまう。
 */
export const FIXED_BY_MAX = 240;

/** Longest downgrade reason the opener carries verbatim, in code points. （導入部がそのまま載せる格下げ理由 1 件の最大長。コードポイント単位） */
export const DOWNGRADE_REASON_MAX_CHARS = 400;

/** Longest run of downgrade reasons the opener carries, in code points. （導入部が載せる格下げ理由の連なり全体の最大長。コードポイント単位） */
export const DOWNGRADE_REASONS_TOTAL_MAX_CHARS = 2000;

/**
 * Raw HTML tag openers made inert — `<` before a tag name, `/` or `?`
 * becomes `&lt;`, which renders as `<`. For model prose the body or a
 * reply carries verbatim after a length cap: a cut inside a balanced
 * `<details>…</details>` left the element open over everything after it
 * (#9940 review, audit 5). Comment grammar (`<!`) is not touched — the
 * gates and retreats govern it, and a balanced comment stays the
 * render-nothing it was. A code span (`` `Map<string, number>` ``) and a
 * URI or e-mail autolink keep their `<`: inside a code span an entity is
 * literal text, and an escaped autolink is no link (#9940 review, audit
 * 6). Applied at the POST, after every projection strip: an escape made
 * before the attribution-off strip pushed a forged footer span past the
 * span cap that strip enforces.
 *
 * 日本語
 * 生の HTML タグの開始を無効化する — タグ名・`/`・`?` の前の `<` を `&lt;` にし、表示上は `<` になる。
 * 本文や返信が長さ上限の後でそのまま運ぶモデルの散文のためのもの: 対になった `<details>…</details>` の
 * 途中で切ると、その要素が後続すべてを覆ったまま開きっぱなしになった（#9940 のレビュー、監査 5）。
 * コメント構文（`<!`）には触れない — それはゲートと後退処理が扱い、対になったコメントは元どおり何も描画
 * しないまま残る。コードスパン（`` `Map<string, number>` ``）と URI / メールの自動リンクは `<` を保つ:
 * コードスパン内では実体参照は文字どおりのテキストになり、エスケープした自動リンクはリンクでなくなるからである
 * （#9940 のレビュー、監査 6）。すべての射影の除去の後、「投稿」時点で適用する: 帰属オフの除去より前に
 * エスケープすると、偽造フッターの範囲がその除去が課す範囲の上限を超えてしまった。
 * 【補足】GitHub の Markdown 描画器（cmark-gfm）の挙動を厳密に模倣して「生きた HTML タグ」だけを
 * 無害化する、このファイルでも特に低レベルな部分。escapeLine() が本体。
 */
export function escapeTagOpeners(text: string): string {
  // ONE LINE AT A TIME, and that is the whole model. Every channel that
  // reaches here is a single line by construction — `ingestEntryList`
  // folds the entry channels, compose refuses a line break in `by`, the
  // downgrade reasons are `\s+`-normalised, and the `Not reviewed:`
  // disclosures are folded at their own call site — so there is no block
  // structure left to model: no fence, no indented block, no HTML block
  // interrupting a paragraph, no lazy continuation. Four review rounds
  // were spent on hand-built and parser-built models of exactly those,
  // each closing one hole and opening the next; a line is the unit the
  // rule below can decide exactly (#9940 review, round 31 reverse audit).
  //
  // The channels are folded at several sites, not one: `collapseEntry` for
  // the entry channels and the `Not reviewed:` disclosures (the `\r\n?`
  // normalisation `ingestEntryList` does first folds nothing on its own),
  // the `\s+` pass for downgrade reasons, `collapseToLine` for the
  // duplicate-drop leg and — at `toDeferredEntries` and again through
  // `boundDeferredLine` — for a Critical deferral's relocation exit, and
  // `scriptLintGate`'s own push. The
  // relocation exit and the gate push join `bodyCriticals` AFTER
  // `ingestEntryList` has run, so the shared fold never sees them. (The
  // deferral LIST line is folded by `mdField` and posts without coming
  // here at all.) `every model-written channel reaches the escape as ONE
  // line` in the tests drives every one of these EXCEPT the gate push,
  // which needs a report fixture and is pinned by `folds its own entry`;
  // it also says which legs are held more than once.
  // Per-line is NOT a conservative fallback — it is the model that the
  // fold makes correct. Handed a multi-line string anyway it differs from
  // the renderer in BOTH directions: it pairs backticks the renderer keeps
  // apart (two paragraphs, a table's cells) and so escapes LESS, and it
  // refuses to pair across a soft break the renderer honours and so
  // escapes MORE. The fold at each call site is the invariant; this pass
  // only relies on it.
  //
  // 日本語
  // 「一度に 1 行」、それがモデルのすべてである。ここに届く経路はすべて構造上 1 行である — `ingestEntryList` は
  // エントリの経路を畳み、compose は `by` 中の改行を拒否し、格下げ理由は `\s+` で正規化され、`Not reviewed:` の
  // 開示はそれ自身の呼び出し箇所で畳まれる — ので、モデル化すべきブロック構造は残っていない: フェンスも、
  // インデントされたブロックも、段落を割り込む HTML ブロックも、遅延継続行も無い。4 回のレビューラウンドが、
  // まさにそれらを手作りやパーサー製でモデル化することに費やされ、それぞれ穴を一つ塞いでは次の穴を開けた。
  // 行こそが、下の規則が正確に判断できる単位である（#9940 のレビュー、ラウンド 31 のリバース監査）。
  //
  // 経路は 1 か所ではなく複数の箇所で畳まれる: エントリの経路と `Not reviewed:` の開示は `collapseEntry`
  // （`ingestEntryList` が先に行う `\r\n?` の正規化は単独では何も畳まない）、格下げ理由は `\s+` のパス、
  // 重複除外の経路と — `toDeferredEntries` で、また `boundDeferredLine` を通して — Critical の先送りの
  // 移し替え出口は `collapseToLine`、そして `scriptLintGate` 自身の push。移し替え出口とゲートの push は
  // `ingestEntryList` の実行「後」に `bodyCriticals` に合流するので、共有の畳み込みはそれらを見ない。
  // （先送り「一覧」の行は `mdField` が畳み、ここを一切通らずに投稿される。）テストの
  // `every model-written channel reaches the escape as ONE line` は、レポートのフィクスチャが必要なゲートの
  // push を「除く」これらすべてを動かし（ゲートの push は `folds its own entry` で固定されている）、どの経路が
  // 複数回保持されているかも示す。
  // 行ごとの処理は保守的な代替策では「ない」 — 畳み込みによって正しくなるモデルである。それでも複数行の
  // 文字列を渡されると、描画器と「両方向」で異なる: 描画器が分けておくバッククォート（2 つの段落、表のセル）を
  // 組にしてしまいエスケープが「少なく」なり、描画器が尊重するソフト改行をまたいだ組を拒否してエスケープが
  // 「多く」なる。各呼び出し箇所での畳み込みが不変条件であり、このパスはそれに依存しているだけである。
  return text
    .split(/(\r\n|[\r\n])/)
    .map((part, i) => (i % 2 === 1 ? part : escapeLine(part)))
    .join('');
}

/**
 * A CommonMark autolink at the start of the slice — URI or e-mail.
 *
 * The `{1,31}` is the spec's 2-to-32-character scheme, and it is fidelity
 * only: an autolink's body admits no `<`, so however this alternative's
 * end is placed it can never carry a tag opener across. A wrong bound
 * costs an escape on text that renders as its own characters either way.
 *
 * 日本語
 * スライスの先頭にある CommonMark の自動リンク — URI またはメール。
 *
 * `{1,31}` は仕様上の 2〜32 文字のスキームで、忠実性のためだけのもの: 自動リンクの本体には `<` が入れない
 * ので、この選択肢の終わりをどこに置いても、タグの開始を越えて運ぶことは決してない。境界が誤っていても、
 * どのみちその文字どおりに描画されるテキストへのエスケープが 1 つ増えるだけである。
 */
const AUTOLINK_RE =
  /^<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*)>/;

/**
 * Where a GFM *extended autolink literal* can START — CANDIDATES only. Each
 * one is then put through the boundary and domain tests cmark-gfm itself
 * runs, because BOTH directions of a wrong answer leak.
 *
 * GFM's "Autolinks (extension)" is not a postprocess — cmark-gfm registers it
 * as an INLINE construct, so it takes part in the same leftmost-first race as
 * code spans and raw HTML, and it runs to the next whitespace. Whichever
 * construct starts EARLIER consumes the other:
 *
 *   MEASURED  a `http://x/<details>` b
 *          -> <p>a <code>http://x/&lt;details&gt;</code> b</p>   (span wins)
 *   MEASURED  a http://y.test/`<details>` b
 *          -> <p>a <a href="…%60">http://y.test/`</a><details>` b</p>
 *             (the URL wins and EATS the opening backtick — the code span
 *              this pass believed in never forms, and the `<details>` it
 *              sheltered is a LIVE element)
 *
 * …and believing in a link the renderer does NOT form leaks the same way,
 * because the run then eats a backtick the renderer left as a delimiter and
 * every later pairing shifts by one:
 *
 *   MEASURED  see http://` `<details>` and stop
 *          -> <p>see http://<code> </code><details>` and stop</p>
 *             (no domain, so cmark forms no link; the first backtick opens a
 *              real code span and the `<details>` is a LIVE element)
 *
 * The three schemes are cmark's and they are matched case-INSENSITIVELY,
 * while `www.` is matched case-SENSITIVELY. MEASURED, `z Xy.test/ q`:
 *   http:// https:// ftp:// HTTP:// FTP:// Http:// fTp://  -> LINK
 *   www.                                                   -> LINK
 *   WWW. Www. wWw. ftps:// sftp:// file:// mailto: irc://  -> no link
 *
 * 日本語
 * GFM の「拡張自動リンクリテラル」が「始まりうる」位置 — 候補のみ。各候補はその後、cmark-gfm 自身が行う
 * 境界とドメインのテストに通す。誤った答えはどちらの方向でも漏れにつながるからである。
 *
 * GFM の「Autolinks (extension)」は後処理ではない — cmark-gfm はそれをインライン構文として登録するので、
 * コードスパンや生 HTML と同じ「最左優先」の競争に参加し、次の空白まで続く。先に始まった構文がもう一方を飲み込む
 * （上の MEASURED の例: 1 つ目はスパンが勝ち、2 つ目は URL が勝って開始のバッククォートを食べてしまう —
 * このパスが信じていたコードスパンは形成されず、それが守っていた `<details>` は生きた要素になる）。
 *
 * …そして描画器が形成「しない」リンクを信じても同じように漏れる。その場合、連続部分が描画器が区切りとして
 * 残したバッククォートを食べ、以降の組がすべて 1 つずれるからである（3 つ目の例: ドメインが無いので cmark は
 * リンクを作らず、最初のバッククォートが本物のコードスパンを開き、`<details>` は生きた要素になる）。
 *
 * 3 つのスキームは cmark のもので大文字小文字を「区別せず」照合し、`www.` は大文字小文字を「区別して」照合する
 * （上の測定結果の表を参照）。
 */
const LINK_CANDIDATE_RE = /(?:[Hh][Tt][Tt][Pp][Ss]?|[Ff][Tt][Pp]):\/\/|www\./g;

/**
 * What may stand in front of a `www.` literal — cmark-gfm's
 * `is_valid_www_boundary`, which is a WHITELIST where the scheme form has a
 * blacklist. MEASURED over 39 preceding characters (`z Xwww.y.test/ q`):
 * start-of-line, space, tab, `(`, `*`, `_` and `~` allow it; every other
 * character tested — `)`, `]`, `-`, `.`, `/`, `<`, `>`, a digit and a
 * non-ASCII letter included — blocks it.
 *
 * 日本語
 * `www.` リテラルの前に置ける文字 — cmark-gfm の `is_valid_www_boundary`。スキーム形式がブラックリストなのに
 * 対し、こちらはホワイトリスト。前置文字 39 種で測定（`z Xwww.y.test/ q`）: 行頭・空白・タブ・`(`・`*`・`_`・`~`
 * なら許され、テストしたそれ以外の文字 — `)`、`]`、`-`、`.`、`/`、`<`、`>`、数字、非 ASCII 文字を含む — は阻む。
 */
const WWW_BOUNDARY = new Set([
  '',
  ' ',
  '\t',
  '\n',
  '\v',
  '\f',
  '\r',
  '(',
  '*',
  '_',
  '~',
]);

/**
 * Everything CommonMark lets stand in front of a line's CONTENT that the
 * inline phase never sees — block-quote markers and their indentation.
 *
 * Deliberately NOT the whole container grammar: a list marker needs a space
 * after it, which already puts whitespace in front of the candidate, so
 * block quotes are the whole of the difference. It also does not model the
 * four-space indent that makes a line indented CODE, where the inline phase
 * never runs at all — that direction only escapes MORE, and `trim()` on
 * every channel puts the shape out of reach anyway.
 *
 * 日本語
 * CommonMark が行の「内容」の前に置くことを許し、インライン処理の段階が決して見ないもの — 引用ブロックの
 * マーカーとそのインデント。
 *
 * 意図的にコンテナ文法全体ではない: リストマーカーは後ろに空白が必要で、それだけで候補の前に空白が置かれる
 * ので、違いは引用ブロックだけである。行をインデントされた「コード」にする 4 文字のインデント（そこでは
 * インライン処理がまったく走らない）もモデル化しない — その方向はエスケープを「多く」するだけで、すべての経路での
 * `trim()` がどのみちその形を到達不能にしている。
 */
const BLOCKQUOTE_PREFIX_RE = /^ {0,3}(?:>[ \t]?)*$/;

/**
 * Longest backtick run cmark-gfm will pair — `MAXBACKTICKS` in inlines.c.
 * MEASURED, `x` + n backticks + `a` + n backticks + `y`: n = 79 and n = 80
 * form a code span, n = 81 and n = 82 do not.
 *
 * 日本語
 * cmark-gfm が組にするバッククォート連続の最大長 — inlines.c の `MAXBACKTICKS`。`x` + n 個 + `a` + n 個 + `y`
 * で測定: n = 79 と 80 はコードスパンを作り、81 と 82 は作らない。
 */
const MAX_BACKTICKS = 80;

/** Every index at which `needle` occurs in `line`, ascending. （`line` 中で `needle` が出現するすべての位置を昇順で返す） */
function occurrences(line: string, needle: string): number[] {
  const out: number[] = [];
  for (
    let k = line.indexOf(needle);
    k !== -1;
    k = line.indexOf(needle, k + 1)
  ) {
    out.push(k);
  }
  return out;
}

/**
 * One line's tag openers made inert, leaving CommonMark code spans, autolinks
 * and the `<!` constructs that really do hide their content alone.
 *
 * Two rules make the model self-consistent, and every arm below is written to
 * keep them:
 *
 *  1. A construct is skipped exactly as far as the RENDERER carries it raw —
 *     and the part of that raw span the HTML parser stops hiding is RAW TEXT,
 *     where no backtick is a delimiter and every `<X` is live.
 *  2. Whether a construct forms is decided by cmark-gfm's own grammar, not by
 *     an approximation of it. Guessing wrong in EITHER direction leaks: a
 *     construct wrongly skipped hides a live tag, and a construct wrongly
 *     REFUSED hands its backticks back to the delimiter pool, where they
 *     re-pair and shelter one (#9940 round 11 F1/F6).
 *
 * Code spans are cmark-gfm's ACTUAL algorithm, not CommonMark 6.1. The spec
 * says a maximal run opens a span the next run of the same length closes;
 * cmark's `scan_to_closing_backticks` additionally carries a memo
 * (`subj->backticks[len]` plus `subj->scanned_for_backticks`) that a
 * SUCCESSFUL scan overwrites, so a later opener of the same length can
 * wrongly conclude there is no closer and stay literal. The spans cmark forms
 * are therefore a strict SUBSET of the spec's, and a span this pass believes
 * in but the renderer does not shelters a live tag:
 *
 *   MEASURED  a ``b` `c`<summary>` here
 *          -> <p>a ``b<code> </code>c`<summary>` here</p>   LIVE <summary>
 *   MEASURED  a `b` `c`<summary>` here                      (control)
 *          -> <p>a <code>b</code> <code>c</code>&lt;summary&gt;` here</p>
 *
 * The leading UNMATCHED run is what arms it: its scan runs to end-of-subject,
 * which sets `scanned_for_backticks`; the next scan succeeds and rewrites
 * `backticks[1]` to ITS closer; the opener after that sees a memo entry at or
 * before its own position and returns "no closer" (#9940 round 11 F9).
 * MEASURED confirmations of each half:
 *   'a ``b`` `c`d` e' -> two spans  (the len-2 opener SUCCEEDS, so its scan
 *                                    never reaches EOF and the memo is not
 *                                    armed)
 *   'a `` `c`d` e'    -> one span   (armed, then one success, then literal)
 * The whole model was differentialled against cmark-gfm over 32,800 generated
 * backtick lines: 0 mismatches in which letters land inside a `<code>`.
 *
 * Backslash escapes run BEFORE the code-span rule and take exactly one
 * backtick, so an opener is the `n - 1` that is left (and opens nothing at
 * `n = 1`) — but a CLOSER and the memo use the RAW run length, because the
 * scan is a raw character walk that knows nothing about backslashes.
 * MEASURED, not assumed:
 *   'x \``a`` y'  -> '<p>x ``a`` y</p>'            opener shrank 2 -> 1
 *   'x \``a` y'   -> '<p>x `<code>a</code> y</p>'  …and paired with a len-1
 *   'x \`a` y'    -> '<p>x `a` y</p>'              n = 1 opens nothing
 *   'x \\`a` y'   -> '<p>x \<code>a</code> y</p>'  even run: full length
 *   'x `a\`` y'   -> '<p>x `a`` y</p>'             CLOSER used raw length 2
 *   'x ``a\`` y'  -> '<p>x <code>a\</code> y</p>'  …and closed a len-2 opener
 *
 * ONE left-to-right pass, which IS the precedence rule: code spans, autolinks,
 * raw HTML and GFM autolink literals are resolved leftmost-first, so at each
 * step the construct that starts earlier consumes the others.
 *
 * Linear: the CDATA scanner and the link-destination regions are one backward
 * pass each, the comment scanner walks disjoint regions plus at most one
 * failing scan (the first failure poisons the family), the code-span memo
 * walks each run O(1) times amortised, `<`/link-start positions are scanned
 * once, and the remaining terminators are read through monotone cursors.
 *
 * 日本語
 * 1 行の中のタグの開始を無効化する。CommonMark のコードスパン、自動リンク、本当に中身を隠す `<!` 構文には手を付けない。
 *
 * モデルを自己矛盾なく保つ規則は 2 つあり、下のすべての分岐はそれを守るように書かれている:
 * 1. 構文は、描画器がそれを生のまま運ぶちょうどその範囲だけ読み飛ばす — そしてその生の範囲のうち、HTML パーサーが
 * 隠すのをやめる部分は RAW TEXT であり、そこではバッククォートは区切りではなく、すべての `<X` が生きている。
 * 2. 構文が形成されるかどうかは、近似ではなく cmark-gfm 自身の文法で決める。どちらの方向に推測を誤っても漏れる:
 * 誤って読み飛ばした構文は生きたタグを隠し、誤って「拒否した」構文はそのバッククォートを区切りの候補に戻し、
 * そこで組み直されてタグを守ってしまう（#9940 ラウンド 11 F1/F6）。
 *
 * コードスパンは CommonMark 6.1 ではなく cmark-gfm の「実際の」アルゴリズムに従う。仕様では最大の連続がスパンを開き、
 * 同じ長さの次の連続が閉じるとされるが、cmark の `scan_to_closing_backticks` はさらにメモ（`subj->backticks[len]` と
 * `subj->scanned_for_backticks`）を持ち、走査が「成功」するとそれが上書きされるので、後の同じ長さの開始が誤って
 * 「閉じが無い」と結論して文字どおりのまま残ることがある。したがって cmark が作るスパンは仕様のものの厳密な
 * 「部分集合」であり、このパスが信じても描画器が作らないスパンは生きたタグを守ってしまう（上の MEASURED の例）。
 *
 * それを作動させるのは先頭の「対にならない」連続: その走査は文字列の終わりまで進み `scanned_for_backticks` を
 * 設定する。次の走査は成功して `backticks[1]` を「その」閉じに書き換える。その次の開始は自分の位置以前にメモの
 * エントリを見て「閉じなし」を返す（#9940 ラウンド 11 F9）。各半分の測定による確認は上のとおり。モデル全体を、
 * 生成した 32,800 行のバッククォート行について cmark-gfm と差分比較し、どの文字が `<code>` 内に入るかについて
 * 不一致は 0 だった。
 *
 * バックスラッシュのエスケープはコードスパン規則より「前」に走り、ちょうど 1 つのバッククォートを取るので、
 * 開始は残った `n - 1` になる（`n = 1` では何も開かない） — だが「閉じ」とメモは「生の」連続長を使う。走査は
 * バックスラッシュについて何も知らない生の文字の走査だからである。上の表は仮定ではなく測定結果。
 *
 * 左から右への 1 回のパス — それ自体が優先順位の規則である: コードスパン、自動リンク、生 HTML、GFM の自動リンク
 * リテラルは最左優先で解決されるので、各ステップで先に始まる構文が他を飲み込む。
 *
 * 線形時間: CDATA の走査とリンク先の領域はそれぞれ後ろ向きの 1 パス、コメントの走査は互いに素な領域と最大 1 回の
 * 失敗する走査（最初の失敗がその系統全体を無効にする）、コードスパンのメモは各連続を償却 O(1) 回だけ辿り、`<` と
 * リンク開始の位置は一度だけ走査し、残りの終端は単調に進むカーソルで読む。
 */
function escapeLine(line: string): string {
  // A `<!` at the START of a line's CONTENT opens a CommonMark HTML BLOCK —
  // type 2 (`<!--`), type 4 (`<!` + a letter) and type 5 (`<![CDATA[`) — and a
  // block is passed through RAW, so the code span and the backslash escape
  // this pass reads to decide an opener is inert DO NOT EXIST there. Escaping
  // the `<` makes the line ordinary text and the rest is rescanned as inline.
  // "Line content" is after the container prefixes, which is why the test is
  // on the characters before the `<`: block-quote markers, list markers and
  // whitespace are the only things CommonMark lets stand there. Only the
  // FIRST `<!` can qualify — a later one has a `<` in front of it — and the
  // remainder handed to the recursion starts with `!`, which fails this class,
  // so the recursion is at most two deep (#9940 review, round 31).
  // UNCHANGED by rounds 10 and 11, and re-verified: 13 container prefixes over
  // four fuzz corpora leaked nothing through cmark-gfm + parse5.
  // The BOM is in the allowed prefix set because cmark strips one at
  // DOCUMENT position 0, which turns a line-leading `<!` behind it into an
  // HTML block while a raw read sees it mid-line. Everywhere else the BOM
  // is ordinary text and this only escapes more, which is free (#9940
  // review, round 31 reverse audit).
  //
  // 日本語
  // 行の「内容」の先頭にある `<!` は CommonMark の HTML「ブロック」を開く — タイプ 2（`<!--`）、タイプ 4（`<!` + 英字）、
  // タイプ 5（`<![CDATA[`） — そしてブロックは「生のまま」通されるので、このパスが開始を無効と判断するために読む
  // コードスパンやバックスラッシュのエスケープは、そこには「存在しない」。`<` をエスケープすると行は普通のテキストに
  // なり、残りはインラインとして再走査される。「行の内容」とはコンテナの接頭辞の後のことで、だからテストは `<` の
  // 前の文字に対して行う: そこに置けるのは引用ブロックのマーカー、リストマーカー、空白だけである。該当しうるのは
  // 「最初の」`<!` だけ — 後のものは前に `<` がある — で、再帰に渡す残りは `!` で始まりこの文字クラスに当てはまら
  // ないので、再帰は最大 2 段（#9940 のレビュー、ラウンド 31）。
  // ラウンド 10 と 11 でも「変更なし」で、再検証済み: 13 種のコンテナ接頭辞を 4 つのファズコーパスに対して試し、
  // cmark-gfm + parse5 で何も漏れなかった。
  // BOM が許可される接頭辞の集合に入っているのは、cmark が「文書の」位置 0 にある BOM を 1 つ取り除くので、その後ろの
  // 行頭の `<!` が HTML ブロックになる一方、生の読み取りではそれが行の途中に見えるからである。それ以外の場所では
  // BOM は普通のテキストで、これはエスケープを多くするだけなので無害（#9940 のレビュー、ラウンド 31 のリバース監査）。
  const bang = line.indexOf('<!');
  if (bang !== -1 && !/[^\uFEFF \t>*+\-.)0-9]/.test(line.slice(0, bang))) {
    return `${line.slice(0, bang)}&lt;${escapeLine(line.slice(bang + 1))}`;
  }

  // ---- one linear pass to collect every scan event ------------------------- （すべての走査イベントを集める 1 回の線形パス）
  const runs: Array<{
    start: number;
    end: number;
    len: number;
    opens: number;
  }> = [];
  for (const m of line.matchAll(/`+/g)) {
    let slashes = 0;
    while (line[m.index - 1 - slashes] === '\\') slashes += 1;
    const len = m[0].length;
    runs.push({
      start: m.index,
      end: m.index + len,
      len,
      opens: slashes % 2 === 1 ? len - 1 : len,
    });
  }
  const angles = occurrences(line, '<');
  const commentEnds = occurrences(line, '-->');
  const bangCloses = occurrences(line, '--!>');
  const gts = occurrences(line, '>');

  // A CommonMark inline link's DESTINATION is scanned as RAW characters at the
  // `]`, so a backtick run inside `](…)` is not a delimiter — the last
  // backtick-eating construct this walk does not otherwise resolve. MEASURED:
  //   '[](``)<summary>``' -> <p><a href="%60%60"></a><summary>``</p>
  //                          the destination ate the first run, the second is
  //                          literal, and the <summary> is a LIVE element.
  // Rather than parse link syntax, a span whose OPENER starts inside a
  // permissive `](` … `)`-or-whitespace region is not allowed to SHELTER a tag
  // opener: the span is still walked and the code-span memo still advances
  // exactly as cmark's does, only the openers inside it are escaped. Both
  // readings are then inert, at the cost of a literal `&lt;` inside a code
  // span in the rare case the destination did not in fact eat the run.
  // ONE backward pass gives every region's end, because scanning forward from
  // each `](` is QUADRATIC on `[x](a[x](a…`, which has neither a `)` nor a
  // space to stop at.
  //
  // 日本語
  // CommonMark のインラインリンクの「リンク先」は `]` の時点で生の文字として走査されるので、`](…)` 内の
  // バッククォート連続は区切りではない — この走査が他では解決しない、バッククォートを食べる最後の構文。
  // 測定結果（上の例）: リンク先が最初の連続を食べ、2 つ目は文字どおりになり、<summary> は生きた要素になる。
  // リンク構文を解析する代わりに、「開始」が緩い `](` … `)` または空白までの領域内で始まるスパンには、タグの開始を
  // 「守る」ことを許さない: スパンは引き続き辿られ、コードスパンのメモも cmark とまったく同じに進むが、その中の
  // 開始だけはエスケープする。こうすればどちらの読みでも無害になり、代償は、リンク先が実際にはその連続を食べ
  // なかった稀なケースで、コードスパン内に文字どおりの `&lt;` が出ることだけである。
  // 後ろ向きの 1 パスで全領域の終わりが得られる。各 `](` から前向きに走査すると、`)` も空白も無い `[x](a[x](a…` で
  // 二次的になってしまうからである。
  const destish: Array<[number, number]> = [];
  if (line.includes('](')) {
    const stopAt = new Int32Array(line.length + 1);
    stopAt[line.length] = line.length;
    for (let p = line.length - 1; p >= 0; p -= 1) {
      // The same four characters, for the same reason: CommonMark ends an
      // unbracketed destination at an ASCII space or control, and `\s`
      // cut it short at U+3000 and U+FEFF, so a span opener the
      // destination really ate was read as a real span.
      //
      // 日本語
      // 同じ 4 文字を、同じ理由で: CommonMark は括弧の無いリンク先を ASCII の空白か制御文字で終わらせるが、`\s` は
      // U+3000 と U+FEFF でも短く切ってしまい、リンク先が実際に食べたスパンの開始を本物のスパンと読んでいた。
      const c = line[p]!;
      stopAt[p] =
        c === ')' || c === ' ' || c === '\t' || c === '\n' || c === '\r'
          ? p
          : stopAt[p + 1]!;
    }
    for (let p = line.indexOf(']('); p !== -1; p = line.indexOf('](', p + 1)) {
      destish.push([p + 2, stopAt[Math.min(p + 2, line.length)]!]);
    }
  }
  // Region starts and ends are both non-decreasing and the walk asks in
  // ascending order, so one cursor answers in O(1).
  //
  // 日本語
  // 領域の開始と終わりはどちらも単調非減少で、走査は昇順で問い合わせるので、カーソル 1 つで O(1) で答えられる。
  let destAt = 0;
  /** End of the `](…)` region holding `k`, or -1 when `k` is in none. （`k` を含む `](…)` 領域の終わり。どれにも含まれなければ -1） */
  const destishEnd = (k: number): number => {
    while (destAt < destish.length && destish[destAt]![1] <= k) destAt += 1;
    return destAt < destish.length && destish[destAt]![0] <= k
      ? destish[destAt]![1]
      : -1;
  };

  // Built once per line, and only when a candidate reaches the domain test.
  // `runEnd[k]` ends the maximal domain-character run at `k`; `prevDot` and
  // `prevUnderscore` are the nearest such character at or before `k`.
  //
  // 日本語
  // 行ごとに一度だけ、しかも候補がドメインのテストに達したときだけ構築する。`runEnd[k]` は `k` から始まる最大の
  // ドメイン文字の連続の終わり、`prevDot` と `prevUnderscore` は `k` 以前で最も近いそれぞれの文字の位置。
  let domainIndex: {
    runEnd: Int32Array;
    prevDot: Int32Array;
    prevUnderscore: Int32Array;
  } | null = null;
  const buildDomainIndex = () => {
    const n = line.length;
    const runEnd = new Int32Array(n + 1);
    const prevDot = new Int32Array(n + 1).fill(-1);
    const prevUnderscore = new Int32Array(n + 1).fill(-1);
    runEnd[n] = n;
    for (let k = n - 1; k >= 0; k -= 1) {
      runEnd[k] = /[A-Za-z0-9_.-]/.test(line[k]!) ? runEnd[k + 1]! : k;
    }
    let dot = -1;
    let underscore = -1;
    for (let k = 0; k < n; k += 1) {
      if (line[k] === '.') dot = k;
      else if (line[k] === '_') underscore = k;
      prevDot[k] = dot;
      prevUnderscore[k] = underscore;
    }
    return { runEnd, prevDot, prevUnderscore };
  };
  const linkStarts: number[] = [];
  for (const m of line.matchAll(LINK_CANDIDATE_RE)) {
    const www = line[m.index] === 'w';
    // cmark's boundary test, per entry point. MEASURED over 39 preceding
    // characters: only an ASCII letter blocks a scheme literal
    // (`z ahttp://y.test/ q` -> no link); a digit, `]`, `)`, `-`, `.` and a
    // non-ASCII letter all allow it. An unmatched `[` blocks it too, but that
    // is a STACK, not a character — see `brackets` in the walk.
    // …and the character it looks at is the one before the line's CONTENT,
    // not before the raw line: the block phase strips block-quote markers
    // before the inline phase runs, so `>www.z.test/p` links while
    // `-www.z.test/p` does not. MEASURED: `>`, `>>`, `> >`, `   >` and
    // `>\twww.` all link, and `>-` does not. Four spaces make the line
    // indented CODE, where cmark runs no inline phase at all and this test
    // therefore over-escapes — the safe direction, and unreachable once
    // every channel has trimmed (#9940 review, round 31 reverse audit).
    //
    // 日本語
    // cmark の境界テストを入口ごとに行う。前置文字 39 種で測定: スキームのリテラルを阻むのは ASCII 英字だけ
    // （`z ahttp://y.test/ q` -> リンクなし）。数字、`]`、`)`、`-`、`.`、非 ASCII 文字はすべて許す。対にならない `[` も
    // 阻むが、それは文字ではなく「スタック」の問題 — 走査中の `brackets` を参照。
    // …そして参照する文字は、生の行の前ではなく行の「内容」の前の文字: ブロック処理の段階がインライン段階の前に
    // 引用ブロックのマーカーを取り除くので、`>www.z.test/p` はリンクになるが `-www.z.test/p` はならない。測定結果:
    // `>`、`>>`、`> >`、`   >`、`>\twww.` はすべてリンクになり、`>-` はならない。4 つの空白は行をインデントされた
    // コードにし、そこでは cmark はインライン段階をまったく実行しないので、このテストは過剰にエスケープする —
    // 安全な方向であり、すべての経路がトリムした後では到達不能（#9940 のレビュー、ラウンド 31 のリバース監査）。
    const pre = BLOCKQUOTE_PREFIX_RE.test(line.slice(0, m.index))
      ? ''
      : (line[m.index - 1] ?? '');
    if (www ? !WWW_BOUNDARY.has(pre) : /[A-Za-z]/.test(pre)) continue;
    // cmark-gfm's `check_domain`. MEASURED after `http://`: the first
    // character must be ALPHANUMERIC (`a` and `1` link; `-`, `_`, `.`, `%`
    // and every other punctuation do not), the domain then runs over
    // `[A-Za-z0-9_.-]` to the first character outside it, and it is refused
    // when a `_` appears in either of the LAST TWO labels — `a_b.c`,
    // `a.b.c_d`, `a_.b` and `a._b` do not link, `a_b.c.d` does. The `www.`
    // form runs the same test over `www.` + the tail, which is why `www.`
    // alone, `www.-a` and `www..` all link while `www._` does not.
    //
    // 日本語
    // cmark-gfm の `check_domain`。`http://` の後で測定: 最初の文字は英数字でなければならず（`a` と `1` はリンク、
    // `-`、`_`、`.`、`%` などの記号はならない）、ドメインはその後 `[A-Za-z0-9_.-]` の外の最初の文字まで続き、
    // 「最後の 2 つ」のラベルのどちらかに `_` があると拒否される — `a_b.c`、`a.b.c_d`、`a_.b`、`a._b` はリンクに
    // ならず、`a_b.c.d` はなる。`www.` 形式は `www.` + 残りに同じテストを行うので、`www.` 単独、`www.-a`、`www..` は
    // すべてリンクになるが `www._` はならない。
    const domain = www ? m.index : m.index + m[0].length;
    if (!/[A-Za-z0-9]/.test(line[domain] ?? '')) continue;
    // Answered from three prefix/suffix arrays rather than by scanning the
    // domain per candidate: `www.a_www.a_…` puts a candidate every six
    // characters, `_` is IN the domain class, and each scan then ran to the
    // end of the line — quadratic, and it did not finish at 75k (#9940
    // review, round 31 reverse audit). The last two labels are what the
    // rule needs, and both are one lookup.
    //
    // 日本語
    // 候補ごとにドメインを走査するのではなく、3 つの前置/後置の配列から答える: `www.a_www.a_…` は 6 文字ごとに
    // 候補を置き、`_` はドメイン文字クラスに「含まれる」ので、各走査が行末まで進んでしまう — 二次的で、7 万 5 千
    // 文字で終わらなかった（#9940 のレビュー、ラウンド 31 のリバース監査）。規則が必要とするのは最後の 2 つの
    // ラベルであり、どちらも 1 回の参照で済む。
    if (domainIndex === null) domainIndex = buildDomainIndex();
    const { runEnd, prevDot, prevUnderscore } = domainIndex;
    const end = runEnd[domain]!;
    // The last `.` in the domain run, then the one before it: the labels
    // the rule looks at are `(lastDot, end)` and `(prevDot, lastDot)`.
    //
    // 日本語
    // ドメインの連続中の最後の `.` と、その一つ前のもの: 規則が見るラベルは `(lastDot, end)` と `(prevDot, lastDot)`。
    const lastDot = end > domain ? prevDot[end - 1]! : -1;
    const inLast = lastDot >= domain ? lastDot : domain - 1;
    if (end > domain && prevUnderscore[end - 1]! > inLast) continue;
    if (lastDot >= domain) {
      const before = lastDot > domain ? prevDot[lastDot - 1]! : -1;
      const inPrev = before >= domain ? before : domain - 1;
      if (lastDot > domain && prevUnderscore[lastDot - 1]! > inPrev) continue;
    }
    linkStarts.push(m.index);
  }

  // Monotone cursors: `skipsFrom` is only ever called with `i` ascending, and
  // each `from` derives from `i`, so every cursor advances at most `line`
  // length times over the whole pass.
  //
  // 日本語
  // 単調なカーソル: `skipsFrom` は常に `i` の昇順で呼ばれ、各 `from` は `i` から導かれるので、どのカーソルも
  // パス全体を通じて最大 `line` の長さ回しか進まない。
  const cursors = [0, 0, 0];
  const firstAt = (which: number, list: number[], from: number): number => {
    let at = cursors[which]!;
    while (at < list.length && list[at]! < from) at += 1;
    cursors[which] = at;
    return at < list.length ? list[at]! : -1;
  };

  // cmark-gfm's CDATA scanner is
  //   "<![CDATA[" ( [^\]] | "]" [^\]] | "]]" [^>] )* "]]>"
  // and it is modelled EXACTLY, as one backward pass: `cdataFrom(k)` is the
  // index just past the `]]>` the scanner reaches from `k`, or -1. "Is there a
  // `]]>` anywhere later" is a DIFFERENT predicate — it accepts two thirds of
  // all trailing-`]` counts cmark refuses, and the escape then skips a section
  // the renderer never formed. MEASURED, `<![CDATA[a` + k x `]` + `>`:
  //   k= 2 forms  k= 3 no  k= 4 no  k= 5 forms  k= 6 no  k= 7 no
  //   k= 8 forms  k= 9 no  k=10 no  k=11 forms               (k ≡ 2 mod 3)
  //   the fixture <![CDATA[<details>arr[0]]]> is mis-parsed
  //     -> <p>the fixture &lt;![CDATA[<details>arr[0]]]&gt; …</p>
  //        a LIVE <details> that folds the rest of the body away
  //        (#9940 round 11 F1).
  // Differentialled against cmark over 10,922 generated sections: 0
  // mismatches.
  //
  // 日本語
  // cmark-gfm の CDATA スキャナーは上の文法であり、後ろ向きの 1 パスとして「正確に」モデル化する: `cdataFrom(k)` は
  // `k` から走査して到達する `]]>` の直後の位置、または -1。「後ろのどこかに `]]>` がある」は「別の」述語である —
  // cmark が拒否する末尾の `]` の個数の 3 分の 2 を受け入れてしまい、エスケープは描画器が形成しなかった
  // セクションを読み飛ばすことになる。測定結果（上の表）: k ≡ 2 (mod 3) のときだけ形成される。上の例のフィクスチャは
  // 誤解析され、本文の残りを折りたたむ生きた <details> になった（#9940 ラウンド 11 F1）。
  // 生成した 10,922 セクションで cmark と差分比較: 不一致 0。
  let cdataReach: Int32Array | null = null;
  const cdataFrom = (k: number): number => {
    if (cdataReach === null) {
      const t = new Int32Array(line.length + 1).fill(-1);
      for (let p = line.length - 1; p >= 0; p -= 1) {
        if (line.startsWith(']]>', p)) {
          t[p] = p + 3;
        } else if (line[p] === ']') {
          // `]` [^\]] consumes two characters; `]]` [^>] consumes three. （`]` + `]` 以外は 2 文字、`]]` + `>` 以外は 3 文字を消費する）
          const next = line[p + 1] === ']' ? p + 3 : p + 2;
          t[p] = next <= line.length ? t[next]! : -1;
        } else {
          t[p] = t[p + 1]!;
        }
      }
      cdataReach = t;
    }
    return k <= line.length ? cdataReach[k]! : -1;
  };

  /**
   * Where cmark-gfm's comment scanner stops, or -1 — the SAME arithmetic the
   * CDATA scanner has, on dashes instead of brackets.
   *
   * The scanner was derived, not read off the spec: over the alphabet
   * {`-`, `>`, other} its residual language has SIX states, and they are
   * "length of the dash run just passed, mod 3", with `>` closing the comment
   * only from a run ≡ 2. MEASURED, `x <!--a` + k x `-` + `>`:
   *   k=0 no  k=1 no  k=2 COMMENT  k=3 no  k=4 no  k=5 COMMENT
   *   k=6 no  k=7 no  k=8 COMMENT
   * and the two abrupt closings are their own alternatives at the very start:
   *   MEASURED  x <!-->z--> y  -> <p>x <!-->z--&gt; y</p>
   *   MEASURED  x <!--->z--> y -> <p>x <!--->z--&gt; y</p>
   * Reading it as "the first `-->` whose text does not end with `-`" refuses
   * eight strings cmark accepts, and a wrong REFUSAL is not safe here (rule 2
   * in the header). Derived exhaustively over 21,845 strings: 0 mismatches.
   *
   * 日本語
   * cmark-gfm のコメントスキャナーが止まる位置、または -1 — CDATA スキャナーと「同じ」計算を、角括弧ではなく
   * ダッシュで行う。
   *
   * このスキャナーは仕様から読み取ったのではなく導出したもの: アルファベット {`-`, `>`, その他} 上で、その残余言語は
   * 6 状態を持ち、それは「直前に通過したダッシュの連続の長さ mod 3」で、`>` がコメントを閉じるのは連続が ≡ 2 の
   * ときだけ（上の測定表）。2 つの唐突な閉じ（`<!-->` と `<!--->`）は先頭でのみ現れるそれ自身の選択肢である。
   * 「テキストが `-` で終わらない最初の `-->`」と読むと cmark が受け入れる 8 つの文字列を拒否してしまい、誤った
   * 「拒否」はここでは安全ではない（ヘッダーの規則 2）。21,845 文字列で網羅的に導出: 不一致 0。
   */
  const commentEndFrom = (i: number): number => {
    if (line.startsWith('<!-->', i)) return i + 5;
    if (line.startsWith('<!--->', i)) return i + 6;
    let dashes = 0;
    for (let k = i + 4; k < line.length; k += 1) {
      const c = line[k]!;
      if (c === '-') {
        dashes += 1;
      } else if (c === '>' && dashes % 3 === 2) {
        return k + 1;
      } else {
        dashes = 0;
      }
    }
    return -1;
  };

  // ONE line-wide flag, and ONLY a failed COMMENT sets it. MEASURED, the full
  // 4 x 4 cross-poisoning matrix:
  //   a failed comment makes cmark read a later COMMENT, a later `<![CDATA[`
  //   and a later `<!X ` as literal text too —
  //     z <!--F <![CDATA[c]]> q -> <p>z &lt;!--F &lt;![CDATA[c]]&gt; q</p>
  //     z <!--F <!D d> q        -> <p>z &lt;!--F &lt;!D d&gt; q</p>
  //     x <!--a<!--->           -> <p>x &lt;!--a&lt;!---&gt;</p>
  //   while a failed CDATA, a failed declaration and a failed processing
  //   instruction poison NOTHING — all twelve of those pairs stay raw:
  //     z <![CDATA[x <!--c--> q -> <p>z &lt;![CDATA[x <!--c--> q</p>
  // Setting the flag on a failed CDATA or declaration as well is the shape
  // that leaks: the refused construct's backticks rejoin the delimiter pool
  // and re-pair around a tag (#9940 round 11 F6).
  //
  // 日本語
  // 行全体で 1 つのフラグで、それを立てるのは失敗した「コメント」だけ。4 x 4 の相互汚染の行列を測定した:
  // 失敗したコメントは、cmark に後続のコメント、`<![CDATA[`、`<!X ` も文字どおりのテキストとして読ませる（上の例）。
  // 一方、失敗した CDATA・宣言・処理命令は何も汚染しない — それら 12 組はすべて生のまま残る。
  // 失敗した CDATA や宣言でもフラグを立てるのは漏れる形である: 拒否された構文のバッククォートが区切りの候補に
  // 戻り、タグを囲んで組み直されてしまう（#9940 ラウンド 11 F6）。
  let noBangConstruct = false;

  /**
   * Where a `<` construct this escape LEAVES ALONE stops HIDING, or -1; the
   * renderer's raw span can run FURTHER, and `rawSpanEnd` says how far.
   *
   * 日本語
   * このエスケープが「手を付けない」`<` 構文が隠すのをやめる位置、または -1。描画器の生の範囲はさらに先まで
   * 続くことがあり、どこまでかは `rawSpanEnd` が示す。
   */
  let rawSpanEnd = -1;
  const skipsFrom = (i: number): number => {
    rawSpanEnd = -1;
    // A backslash-escaped `<` is a literal character: it opens no comment, no
    // CDATA, no declaration and no autolink, and it is already inert.
    //
    // 日本語
    // バックスラッシュでエスケープされた `<` は文字どおりの文字: コメントも CDATA も宣言も自動リンクも開かず、すでに無害。
    let slashes = 0;
    while (line[i - 1 - slashes] === '\\') slashes += 1;
    if (slashes % 2 === 1) return i + 1;

    // `?` is a legal e-mail local-part character, so `<?x@y.test>` matches the
    // autolink alternative — but CommonMark reads a line opening `<?` as HTML
    // block type 3 in the BLOCK phase, before autolinks exist, and an inline
    // `<?…>` is a raw processing instruction either way. Escaping covers both,
    // and escaping is also what stops the renderer forming the instruction
    // whose interior this pass would otherwise have to model.
    //
    // 日本語
    // `?` はメールのローカル部に使える文字なので `<?x@y.test>` は自動リンクの選択肢に一致する — だが CommonMark は
    // `<?` で始まる行を、自動リンクが存在する前のブロック段階で HTML ブロックのタイプ 3 として読み、インラインの
    // `<?…>` もどのみち生の処理命令である。エスケープすれば両方をカバーでき、またエスケープすることで、このパスが
    // そうでなければ内部をモデル化しなければならない処理命令を描画器が形成するのも止められる。
    if (line[i + 1] === '?') return -1;

    // Autolinks are tried BEFORE the `<!` family because cmark-gfm's
    // `handle_pointy_brace` tries them first (URI, then e-mail, then the HTML
    // scanners). `!` and `-` are legal e-mail local-part characters, so a `<!`
    // sequence carrying an `@` is an AUTOLINK to the renderer and no comment
    // forms. MEASURED:
    //   '`<!--@t><div>-->' -> <p>`<a href="mailto:!--@t">!--@t</a><div>--&gt;</p>
    //                         the <div> behind it is a LIVE element
    //   '`<!--a><div>-->'  -> <p>`<!--a><div>--></p>       (no `@`: a comment)
    //
    // 日本語
    // 自動リンクを `<!` 系統より「先に」試すのは、cmark-gfm の `handle_pointy_brace` がそれらを先に試すからである
    // （URI、次にメール、次に HTML スキャナー）。`!` と `-` はメールのローカル部に使える文字なので、`@` を含む `<!`
    // の並びは描画器にとって「自動リンク」であり、コメントは形成されない。測定結果は上のとおり
    // （`@` があると後ろの <div> が生きた要素になる。`@` が無ければコメント）。
    const link = AUTOLINK_RE.exec(line.slice(i));
    if (link !== null) return i + link[0].length;

    if (line.startsWith('<!--', i)) {
      if (noBangConstruct) return -1;
      const end = commentEndFrom(i);
      if (end === -1) {
        noBangConstruct = true;
        return -1;
      }
      // The RENDERER carries the whole comment raw…
      // 描画器はコメント全体を生のまま運ぶ…
      rawSpanEnd = end;
      // …but what the HTML PARSER hides stops at the earlier of the comment's
      // own close and `--!>` (HTML5 comment-end-bang), and the rest of the raw
      // span is RAW TEXT that no markdown construct lives in:
      //   MEASURED  x <!-- a --!> <details> --> y
      //          -> cmark passes the whole span raw; parse5 closes the comment
      //             at `--!>` and the <details> is a LIVE element
      //   MEASURED  x <!-- a --!>` --> <details>` here
      //          -> the backtick this pass read as a delimiter is raw text to
      //             the renderer, and the phantom span sheltered a LIVE
      //             <details> (#9940 round 11 F5)
      // The HTML5 tokenizer's own comment-end is NOT cmark's: it closes at
      // the FIRST `--`(`-`*)`>` or `--`(`-`*)`!>`, i.e. at the first `-->` or
      // `--!>` SUBSTRING, with no mod-3 arithmetic anywhere. MEASURED:
      //   'c<!-----><details>-->'
      //     -> cmark carries the WHOLE span raw (the closing dash run is 2),
      //        parse5 closes the comment at the `>` after `----->`, and the
      //        <details> behind it is a LIVE element.
      //
      // 日本語
      // …だが HTML パーサーが隠すのは、コメント自身の閉じと `--!>`（HTML5 の comment-end-bang）の早い方までで、
      // 生の範囲の残りはどの Markdown 構文も存在しない RAW TEXT になる（上の 2 つの測定例: どちらも生きた <details>
      // が出る。#9940 ラウンド 11 F5）。
      // HTML5 トークナイザー自身のコメント終端は cmark のものではない: 最初の `--`(`-`*)`>` または `--`(`-`*)`!>`、
      // つまり最初の `-->` か `--!>` の「部分文字列」で閉じ、mod 3 の計算はどこにも無い。測定例: cmark は範囲全体を
      // 生のまま運ぶが、parse5 は `----->` の後の `>` でコメントを閉じ、その後ろの <details> は生きた要素になる。
      const htmlEnd = firstAt(0, commentEnds, i + 4);
      const bangClose = firstAt(1, bangCloses, i + 4);
      let hide = end;
      if (htmlEnd !== -1 && htmlEnd + 3 < hide) hide = htmlEnd + 3;
      if (bangClose !== -1 && bangClose + 4 < hide) hide = bangClose + 4;
      return hide;
    }

    if (line.startsWith('<![CDATA[', i)) {
      const cdataEnd = noBangConstruct ? -1 : cdataFrom(i + 9);
      if (cdataEnd === -1) {
        // MEASURED  x <![CDATA[ y <details> z
        //        -> <p>x &lt;![CDATA[ y <details> z</p>   (NOT a construct,
        //           and the <details> is live, so -1 and escape it)
        //
        // 日本語
        // （構文ではなく、<details> は生きているので -1 を返してエスケープする）
        return -1;
      }
      rawSpanEnd = cdataEnd;
      // What it HIDES ends at the FIRST `>`, not at `]]>`: cmark hands the
      // whole span to the HTML parser, which closes a BOGUS COMMENT there, and
      // everything after it is live HTML.
      //   MEASURED  x <![CDATA[ a > b <details> ]]> y
      //          -> cmark passes it raw; parse5 yields a LIVE <details>
      //   MEASURED  x <![CDATA[>`]]><details>` here
      //          -> the tail's backtick is raw text to the renderer, so the
      //             span this pass believed in never formed (round 11 F5)
      // `<![CDATA[` holds no `>`, so a formed section always has one.
      //
      // 日本語
      // それが「隠す」範囲は `]]>` ではなく最初の `>` で終わる: cmark は範囲全体を HTML パーサーに渡し、パーサーは
      // そこで BOGUS COMMENT を閉じ、その後はすべて生きた HTML になる（上の測定例。ラウンド 11 F5）。
      // `<![CDATA[` 自体は `>` を含まないので、形成されたセクションには必ず 1 つある。
      const gt = firstAt(2, gts, i + 2);
      return gt === -1 ? cdataEnd : gt + 1;
    }

    if (/^<![A-Za-z]/.test(line.slice(i, i + 3))) {
      // cmark-gfm's inline declaration is `<!`, one or more UPPERCASE ASCII
      // letters, WHITESPACE, `[^>]*`, `>`. Derived exhaustively over 11,110
      // strings: no disagreement. MEASURED:
      //   x <!A <div> y   -> declaration (raw)
      //   x <!A<div> y    -> <p>x &lt;!A<div> y</p>   — NOT a declaration,
      //                      and the <div> inside is LIVE
      //   x <!a <div> y   -> <p>x &lt;!a <div> y</p>  — lowercase: NOT one
      //   x <!A1 <div> y  -> NOT one — the name is [A-Z]+ and nothing else
      //   x <!AB\t<div> y -> declaration (tab counts as whitespace)
      //
      // 日本語
      // cmark-gfm のインライン宣言は `<!`、1 文字以上の ASCII「大文字」、空白、`[^>]*`、`>`。11,110 文字列で網羅的に
      // 導出: 不一致なし。測定結果は上の表のとおり（宣言にならない場合、中の <div> は生きている）。
      if (noBangConstruct || !/^<![A-Z]+[ \t\n\v\f\r]/.test(line.slice(i))) {
        return -1;
      }
      const end = firstAt(2, gts, i + 2);
      // A declaration's raw span and its hidden span end at the same `>`.
      // 宣言の生の範囲と隠される範囲は同じ `>` で終わる。
      return end === -1 ? -1 : end + 1;
    }

    return -1;
  };

  // ---- cmark-gfm's code-span scanner ---------------------------------------
  // `backticks[n]` is the START of the last run of length `n` any scan has
  // walked over (the closer included); `scannedForBackticks` is set only when
  // a scan reaches end-of-subject. The early return then reads a stale memo,
  // which is the whole of F9. `escapeTagOpeners` is applied one LINE at a time
  // and every channel folds to a line before it, so the line IS the subject
  // the memo lives on.
  //
  // 日本語
  // cmark-gfm のコードスパンスキャナー。`backticks[n]` は、どれかの走査が通過した長さ `n` の最後の連続の「開始位置」
  // （閉じも含む）。`scannedForBackticks` は走査が文字列の終わりに達したときだけ立つ。早期リターンはそのとき古い
  // メモを読む — それが F9 のすべてである。`escapeTagOpeners` は 1「行」ずつ適用され、すべての経路はその前に 1 行に
  // 畳まれるので、行こそがメモの対象となる文字列（subject）である。
  const backticks = new Int32Array(MAX_BACKTICKS + 1);
  let scannedForBackticks = false;
  /** cmark-gfm inlines.c `scan_to_closing_backticks`, over the run array. （cmark-gfm の inlines.c にある `scan_to_closing_backticks` を、連続の配列上で再現したもの） */
  const closerFor = (openLen: number, fromRun: number, at: number): number => {
    if (openLen < 1 || openLen > MAX_BACKTICKS) return -1;
    if (scannedForBackticks && backticks[openLen]! <= at) return -1;
    for (let k = fromRun; k < runs.length; k += 1) {
      const r = runs[k]!;
      if (r.len <= MAX_BACKTICKS) backticks[r.len] = r.start;
      if (r.len === openLen) return r.end;
    }
    scannedForBackticks = true;
    return -1;
  };

  // ---- the leftmost-first walk -------------------------------------------- （最左優先の走査）
  let angle = 0;
  let linkAt = 0;
  let out = '';
  let at = 0;
  let run = 0;
  let i = 0;
  // cmark-gfm suppresses a GFM autolink literal while a link opener is still
  // unmatched — a STACK, not the preceding character. MEASURED:
  //   'z [http://y.test/ q'    -> no link    'z [x] http://y.test/ q'  -> LINK
  //   'z [x http://y.test/ q'  -> no link    'z [x](y) http://…'       -> LINK
  //   'z [[ http://y.test/ q'  -> no link    'z ] http://y.test/ q'    -> LINK
  //   'z ![x http://y.test/ q' -> no link    'z \\[x http://y.test/ q' -> LINK
  //   'z [x www.y.test/ q'     -> no link    'z `[`x http://y.test/ q' -> LINK
  // Believing in a link cmark does not form steals a backtick from the
  // delimiter pool and shifts every later pairing, which is how it leaks:
  //   MEASURED  see [http://y.test/` `<details>` and stop
  //          -> <p>see [http://y.test/<code> </code><details>` and stop</p>
  //             a LIVE <details> (#9940 round 11 F8).
  // Only brackets in ORDINARY TEXT count: one inside a code span, a raw span,
  // a URL run or behind a backslash never opened anything for cmark either.
  //
  // 日本語
  // cmark-gfm は、リンクの開き括弧が対になっていない間は GFM 自動リンクリテラルを抑止する — 直前の文字ではなく
  // 「スタック」の問題。測定結果は上の表のとおり。cmark が形成しないリンクを信じると、区切りの候補からバッククォートを
  // 盗んで以降の組をすべてずらし、それが漏れの原因になる（上の例: 生きた <details>。#9940 ラウンド 11 F8）。
  // 数えるのは「普通のテキスト」中の角括弧だけ: コードスパン・生の範囲・URL の連続の中や、バックスラッシュの後ろに
  // あるものは、cmark にとっても何も開いていない。
  let brackets = 0;
  /**
   * Ordinary text and URL runs: `<` before a tag name, `/` or `?` goes inert.
   * `<!` is NOT escaped here — `skipsFrom` has already decided the construct
   * with cmark's own grammar, so a `<!` it refused is one the renderer refuses
   * too, and both sides then read the characters after it the same way.
   *
   * 日本語
   * 普通のテキストと URL の連続用: タグ名・`/`・`?` の前の `<` を無効化する。`<!` はここではエスケープ「しない」 —
   * `skipsFrom` がすでに cmark 自身の文法で構文を判断しているので、それが拒否した `<!` は描画器も拒否するものであり、
   * 両者はその後の文字を同じように読む。
   */
  const escapeAngleAt = (k: number): void => {
    if (/[A-Za-z/?]/.test(line[k + 1] ?? '')) {
      out += line.slice(at, k) + '&lt;';
      at = k + 1;
    }
  };
  /**
   * A RAW-TEXT tail — the part of a construct's raw span the HTML parser has
   * stopped hiding. `<!` IS escaped here: the text reaches the HTML parser
   * directly, where `<!--` opens a comment that runs to the END OF THE
   * DOCUMENT and takes every later blocker and the footer with it.
   *   MEASURED  x <![CDATA[a><!--]]>
   *          -> <p>x <![CDATA[a><!--]]></p>, and parse5 hides everything
   *             after it — no leaked ELEMENT at all, so an element scan
   *             misses it (#9940 round 11 F3).
   *
   * 日本語
   * RAW TEXT の末尾 — 構文の生の範囲のうち HTML パーサーが隠すのをやめた部分。ここでは `<!` もエスケープ「する」:
   * そのテキストは直接 HTML パーサーに届き、そこで `<!--` は「文書の終わりまで」続くコメントを開き、後続のブロッカーと
   * フッターをすべて巻き込む（上の測定例: 漏れた「要素」が一切無いので、要素を探す走査では見逃す。#9940 ラウンド 11 F3）。
   */
  const escapeRawAngleAt = (k: number): void => {
    if (/[A-Za-z/?!]/.test(line[k + 1] ?? '')) {
      out += line.slice(at, k) + '&lt;';
      at = k + 1;
    }
  };
  const escapeRegion = (
    from: number,
    to: number,
    one: (k: number) => void,
  ): void => {
    while (angle < angles.length && angles[angle]! < from) angle += 1;
    while (angle < angles.length && angles[angle]! < to) {
      one(angles[angle]!);
      angle += 1;
    }
  };
  while (i < line.length) {
    while (run < runs.length && runs[run]!.start < i) run += 1;
    while (angle < angles.length && angles[angle]! < i) angle += 1;
    while (linkAt < linkStarts.length && linkStarts[linkAt]! < i) linkAt += 1;
    const nextRun = run < runs.length ? runs[run]!.start : line.length;
    const nextAngle = angle < angles.length ? angles[angle]! : line.length;
    const nextLink =
      linkAt < linkStarts.length ? linkStarts[linkAt]! : line.length;
    const next = Math.min(nextRun, nextAngle, nextLink);
    if (i < next) {
      // Ordinary text up to the next construct that can start — the only
      // region whose brackets are link openers.
      //
      // 日本語
      // 次に始まりうる構文までの普通のテキスト — 角括弧がリンクの開始になる唯一の領域。
      for (let k = i; k < next; k += 1) {
        const c = line[k]!;
        if (c !== '[' && c !== ']') continue;
        let slashes = 0;
        while (line[k - 1 - slashes] === '\\') slashes += 1;
        if (slashes % 2 === 1) continue;
        if (c === '[') brackets += 1;
        else if (brackets > 0) brackets -= 1;
      }
      i = next;
      continue;
    }
    if (i === nextAngle) {
      const skipTo = skipsFrom(i);
      if (skipTo !== -1) {
        // A construct that STARTS inside a link destination may not exist at
        // all — the destination is raw characters to the renderer. MEASURED:
        //   '[](><!--)<summary>-->'
        //     -> <p><a href="%3E%3C!--"></a><summary>--&gt;</p>
        //        the destination ate the `<!--`, so no comment forms and the
        //        <summary> behind it is a LIVE element.
        // Both readings are covered by capping what the skip may HIDE at the
        // destination's own end and escaping the rest of the span: under the
        // link reading everything past the `)` is ordinary text, and under the
        // comment reading the extra escapes land inside a comment, where they
        // are invisible either way.
        //
        // 日本語
        // リンク先の中で「始まる」構文はそもそも存在しないかもしれない — 描画器にとってリンク先は生の文字だからである。
        // 測定例（上）: リンク先が `<!--` を食べたのでコメントは形成されず、後ろの <summary> は生きた要素になる。
        // 読み飛ばしが「隠す」範囲をリンク先自身の終わりで頭打ちにし、範囲の残りをエスケープすることで両方の読みをカバーする:
        // リンクとして読めば `)` 以降はすべて普通のテキストであり、コメントとして読めば余分なエスケープはコメント内に
        // 入るので、どちらにせよ見えない。
        const span = rawSpanEnd > skipTo ? rawSpanEnd : skipTo;
        const dest = destishEnd(i);
        const hide = dest === -1 ? skipTo : Math.min(skipTo, dest);
        if (hide < span) escapeRegion(hide, span, escapeRawAngleAt);
        i = span;
        continue;
      }
      escapeAngleAt(i);
      i += 1;
      continue;
    }
    if (i === nextLink) {
      if (brackets > 0) {
        // An unmatched link opener is still on the stack: cmark forms no
        // literal here, so this is ordinary text and its backticks are
        // delimiters again.
        //
        // 日本語
        // 対になっていないリンクの開き括弧がまだスタックにある: cmark はここでリテラルを形成しないので、これは普通の
        // テキストであり、そのバッククォートは再び区切りになる。
        linkAt += 1;
        continue;
      }
      // A GFM autolink literal, consumed to the next WHITESPACE — not to the
      // next `<`, which is where cmark stops it. Escaping a `<` that ended the
      // URL turns it into `&lt;`, which is not a `<` any more, so on the
      // POSTED text the run keeps going and swallows whatever followed —
      // measured as a live element two escapes later. Consuming to whitespace
      // and making every opener inside the run inert is the fixpoint: a run
      // with no `<` in it cannot host a tag, and the reader sees the same
      // characters either way (`&lt;` decodes to `<` in the link text).
      //   MEASURED  a http://y.test/\<details> b
      //          -> <p>a <a href="…%5C">http://y.test/\</a><details> b</p>
      //             (the URL ate the backslash, so it escaped nothing)
      // A `<` this pass will NOT escape does still end the run, because on the
      // posted text it still ends the renderer's link; the text after it is
      // ordinary inline again and its backticks are delimiters again. `<!` is
      // escaped INSIDE the run, so a `<!--` there never becomes a construct
      // for either side — which is how F4 (a `<!--` in a URL run that failed
      // for cmark and poisoned the line, while this pass never saw it) closes.
      // It must be escaped rather than left to `skipsFrom`: the URL literal
      // ate the backslash in front of it, so `skipsFrom` would read
      // `ftp://y\\<!--<!A <select>` as a backslash-escaped `<` and skip the
      // poison entirely — MEASURED, a LIVE <select>.
      // The run ends at the four characters cmark stops on, NOT at `\s`:
      // MEASURED by sweeping every ASCII code point and fourteen Unicode
      // spaces through `www.z.test/pX<c>ENDZ q`, the literal stops only at
      // space, tab, LF, CR and `<`. Reading `\s` cut the run short at
      // U+000B, U+000C, U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029,
      // U+202F, U+205F, U+3000 and U+FEFF — thirteen characters after which
      // this pass went back to ordinary inline reading of text cmark is
      // still carrying as a raw URL, so a backslash it thought made a `<`
      // inert (the URL ate it) or a backtick pair it thought was a span
      // (the URL ate the opener) let the tag out LIVE (#9940 review, round
      // 31 reverse audit).
      //
      // 日本語
      // GFM 自動リンクリテラル。次の「空白」まで消費する — cmark がそれを止める次の `<` までではない。URL を終わらせた
      // `<` をエスケープすると `&lt;` になり、もはや `<` ではないので、「投稿された」テキスト上では連続が続いて後ろのものを
      // 飲み込んでしまう — エスケープ 2 回後に生きた要素が出たと測定された。空白まで消費し、連続内のすべての開始を
      // 無効化するのが不動点である: `<` を含まない連続はタグを宿せず、読み手はどちらにせよ同じ文字を見る（リンクテキスト
      // 中の `&lt;` は `<` にデコードされる）。上の測定例: URL がバックスラッシュを食べたので、何もエスケープされなかった。
      // このパスがエスケープ「しない」`<` は依然として連続を終わらせる。投稿されたテキスト上でも描画器のリンクを終わらせる
      // からであり、その後のテキストは再び普通のインラインで、そのバッククォートは再び区切りになる。`<!` は連続の「中で」
      // エスケープするので、そこの `<!--` はどちらの側にとっても構文にならない — これで F4（URL の連続中の `<!--` が cmark
      // にとっては失敗して行を汚染したのに、このパスはそれを見ていなかった）が閉じる。`skipsFrom` に任せずエスケープしな
      // ければならない: URL リテラルはその前のバックスラッシュを食べているので、`skipsFrom` は `ftp://y\\<!--<!A <select>` を
      // バックスラッシュでエスケープされた `<` と読み、汚染を完全に読み飛ばしてしまう — 測定結果、生きた <select>。
      // 連続は `\s` ではなく、cmark が止まる 4 文字で終わる: `www.z.test/pX<c>ENDZ q` にすべての ASCII コードポイントと
      // 14 種の Unicode 空白を流して測定すると、リテラルが止まるのは空白・タブ・LF・CR・`<` だけだった。`\s` で読むと、
      // U+000B、U+000C、U+00A0、U+1680、U+2000〜U+200A、U+2028、U+2029、U+202F、U+205F、U+3000、U+FEFF で連続を短く
      // 切ってしまった — この 13 文字の後、このパスは cmark がまだ生の URL として運んでいるテキストを普通のインラインとして
      // 読み直していたので、`<` を無効化したと思ったバックスラッシュ（URL が食べた）や、スパンだと思ったバッククォートの組
      // （URL が開始を食べた）が、タグを生きたまま外に出してしまった（#9940 のレビュー、ラウンド 31 のリバース監査）。
      let end = i;
      while (end < line.length) {
        const c = line[end]!;
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
        if (c === '<' && !/[A-Za-z/?!]/.test(line[end + 1] ?? '')) break;
        end += 1;
      }
      escapeRegion(i, end, escapeRawAngleAt);
      i = end;
      continue;
    }
    // A backtick run: it opens a span iff cmark's scanner finds a closer. （バッククォートの連続: cmark のスキャナーが閉じを見つけた場合に限りスパンを開く）
    const r = runs[run]!;
    const closer = closerFor(r.opens, run + 1, r.end);
    // A span consumes its content; nothing inside it is escaped — unless the
    // opener sits in a link destination, where the renderer may never have
    // formed the span at all (see `destish`).
    //
    // 日本語
    // スパンは中身を消費し、中のものは何もエスケープしない — ただし開始がリンク先の中にある場合は別で、描画器は
    // そもそもスパンを形成していないかもしれない（`destish` を参照）。
    if (closer !== -1 && destishEnd(r.start) !== -1) {
      escapeRegion(r.end, closer - r.opens, escapeAngleAt);
    }
    i = closer === -1 ? r.end : closer;
  }
  return out + line.slice(at);
}

/**
 * `fixedFindings` through the boundary's shape gate: an array of
 * `{id, by?}` where the id is a WHOLE ledger id (`LEDGER_ID_SHAPE` — the
 * same admission test the marker's serializer applies) and `by`, when
 * present, is one non-empty line. Anything else is a malformed state and
 * refuses the compose, like a NaN count — a ruling that cannot name the
 * entry it retires must not silently resolve nothing, or everything it
 * half-matched.
 *
 * One ruling per id: a model that records the same entry fixed twice
 * (once per location of a multi-site finding, say) would otherwise post
 * two near-identical `fixed by` replies into the thread and resolve it
 * twice. Well-shaped duplicates are not a refusal — the FIRST ruling
 * stands, exactly the dedup the ledger builder applies to a second draft
 * under a carried id.
 *
 * 日本語
 * `fixedFindings` を境界の形のゲートに通す: `{id, by?}` の配列で、id は台帳 id「全体」（`LEDGER_ID_SHAPE` —
 * マーカーのシリアライザーが適用するのと同じ受け入れテスト）、`by` は存在する場合、空でない 1 行。それ以外は
 * 不正な状態であり、NaN の件数と同様に compose を拒否する — 退役させるエントリを名指せない裁定が、黙って何も
 * 解決しなかったり、半端に一致したものをすべて解決したりしてはならない。
 *
 * id ごとに裁定は 1 つ: 同じエントリを 2 回 fixed と記録するモデル（例: 複数箇所の指摘の場所ごとに 1 回）は、
 * そうしないとスレッドにほぼ同じ `fixed by` 返信を 2 つ投稿し、2 回解決してしまう。形の正しい重複は拒否しない —
 * 「最初の」裁定が有効で、台帳構築処理が持ち回り id の下の 2 つ目の起草に適用するのとまったく同じ重複排除である。
 * 【注意: 実装との差異】この JSDoc は直後の BILINGUAL_FOLD_OPEN ではなく、下の ingestFixedFindings()
 * を説明している（間に別の宣言が挟まって位置がずれている）。
 */
/**
 * Where the bilingual body's Chinese half begins — the English half, then
 * this fold opener, then the Chinese half. Named once because `submit`
 * splits the posted body on it: the opener clause it reconciles after the
 * thread-lifecycle diversion exists in BOTH halves, and a whole-body
 * first-occurrence replace of the Chinese clause hit model text in the
 * English half (a duplicate-drop note quoting the phrase) while the real
 * Chinese opener kept it (#9940 review, audit).
 *
 * 日本語
 * 二言語の本文で中国語の半分が始まる位置 — 英語の半分、続いてこの折りたたみの開始、続いて中国語の半分。
 * 一度だけ名前を付けるのは `submit` が投稿本文をこれで分割するからである: スレッドの扱いによる振り替えの後に
 * `submit` が調整する導入部の節は「両方」の半分に存在し、中国語の節を本文全体で最初の出現について置換すると、
 * 英語の半分のモデルのテキスト（その句を引用した重複除外の注記）に当たってしまい、本物の中国語の導入部はそれを
 * 残したままになった（#9940 のレビュー、監査）。
 * 【補足】`<details><summary>中文说明</summary>` は GitHub 上で折りたたみ表示になる HTML。
 */
export const BILINGUAL_FOLD_OPEN =
  '\n\n<details>\n<summary>中文说明</summary>\n\n';

/**
 * The opener's inline-Suggestions clause, named once because TWO ends act
 * on it: this module writes it off the posting count, and `submit` strips
 * it again when the thread lifecycle's diversion — which runs AFTER the
 * compose — drains every inline Suggestion into thread replies, so the
 * clause would otherwise post beside an empty comments array (#9940
 * review, round 23). A restated string at either end is the drift class
 * this file's header describes.
 *
 * 日本語
 * 導入部のインライン Suggestion の節。2 つの端がこれに作用するので一度だけ名前を付ける: このモジュールは投稿件数
 * からそれを書き、`submit` はスレッドの扱いによる振り替え — compose の「後」に走る — がすべてのインライン Suggestion
 * をスレッドへの返信に流したときにそれを再び取り除く。そうしないと空のコメント配列の横でこの節が投稿されて
 * しまうからである（#9940 のレビュー、ラウンド 23）。どちらかの端で文字列を書き直すのは、このファイルのヘッダーが
 * 述べる「ずれ」の類である。
 * 【補足】`as const` はオブジェクトを読み取り専用のリテラル型として固定する TypeScript の構文（Java の final より強く、型レベルで値が固定される）。
 */
export const INLINE_SUGGESTIONS_CLAUSE = {
  en: 'Suggestions are inline.',
  zh: '建议见行内评论。',
} as const;

/** Non-overlapping occurrences of `needle` in `text`. （`text` 中の `needle` の重ならない出現。【注意: 実装との差異】直後に対応する関数は無く、この 1 行 JSDoc は取り残されている） */
/**
 * Whether the text opens an HTML comment it never closes — an opener left
 * after every closed comment is removed. A count comparison passed
 * `--> <!--` (one of each, the opener still open) (#9940 review, audit).
 *
 * 日本語
 * テキストが閉じないまま HTML コメントを開いているか — 閉じたコメントをすべて除いた後に開始が残っているか。
 * 件数の比較では `--> <!--`（各 1 つずつだが、開始は開いたまま）を通してしまった（#9940 のレビュー、監査）。
 */
function opensUnclosedComment(text: string): boolean {
  // One forward pass — each opener is closed by the first `-->` after its
  // four characters, and the scan resumes past that close (the shape a
  // lazy `<!--[\s\S]*?-->` match takes, without re-scanning to the end
  // from every opener: a hundred thousand `<!--` cost seconds) (#9940
  // review, audit 4).
  //
  // 日本語
  // 前向きの 1 パス — 各開始はその 4 文字の後の最初の `-->` で閉じ、走査はその閉じの後から再開する（遅延一致
  // `<!--[\s\S]*?-->` と同じ形だが、各開始から末尾まで再走査しない: 10 万個の `<!--` で数秒かかった）
  // （#9940 のレビュー、監査 4）。
  let from = 0;
  for (;;) {
    const open = text.indexOf('<!--', from);
    if (open === -1) return false;
    // `<!-->` and `<!--->` are empty comments (CommonMark 0.31, HTML). （`<!-->` と `<!--->` は空のコメント）
    if (text.startsWith('>', open + 4)) {
      from = open + 5;
      continue;
    }
    if (text.startsWith('->', open + 4)) {
      from = open + 6;
      continue;
    }
    const close = text.indexOf('-->', open + 4);
    if (close === -1) return true;
    from = close + 3;
  }
}

// 【補足】上方（BILINGUAL_FOLD_OPEN の直前）に取り残された JSDoc が、本来この関数の説明である:
// `fixedFindings` を境界で検証し、id は正規の台帳 id、by は 1 行の散文に限る。重複 id は最初のものだけを残す。
// 返り値は submit.ts のスレッド扱い（返信 `R1-2 fixed by …` + 解決）にそのまま使われる。
export function ingestFixedFindings(value: unknown): FixedFinding[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error(
      'compose-review: `fixedFindings` must be an array of ' +
        '`{"id": "R<round>-<n>", "by": "<what fixed it>"}` entries — one ' +
        'per Step 6 `fixed` ruling.',
    );
  }
  const seen = new Set<string>();
  const out: FixedFinding[] = [];
  value.forEach((entry, i) => {
    const at = `fixedFindings[${i}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(
        `compose-review: ${at} is not an object — a fixed ruling is ` +
          '`{"id": "R<round>-<n>", "by": "<what fixed it>"}`.',
      );
    }
    const { id, by } = entry as { id?: unknown; by?: unknown };
    if (typeof id !== 'string' || !LEDGER_ID_SHAPE.test(id)) {
      throw new Error(
        `compose-review: ${at} carries no ledger id — a fixed ruling ` +
          `names the entry it retires (R<round>-<n>), got ` +
          `${JSON.stringify(id)}.`,
      );
    }
    // The serializer's bounds beside its shape — `isLedgerFinding` also
    // caps the id's length and its round, so an id past either names an
    // entry no ledger ever held: the ruling would resolve nothing while
    // the unbounded token rides the receipt, the artifact, and (when a
    // forged thread matches) the reply body verbatim. A refusal, not a
    // slice — a cut id is a different id (#9940 review, round 14). The
    // spelling must be CANONICAL too: the shape tolerates leading zeros
    // (`R01-2`, `Number('01')` is 1) that no minted entry or posted root
    // ever carries, and every downstream join — the gate's fixedIds set,
    // the dedup below, the thread matcher's map — is raw-string
    // equality, so such a ruling passed every gate, retired nothing, and
    // defeated the two-way refusal beside a still-standing `R1-2`
    // re-post. Tightened HERE, not in the shared token (#9940 review,
    // round 25).
    //
    // 日本語
    // シリアライザーの形の横にある上限も適用する — `isLedgerFinding` は id の長さとラウンドも上限で抑えるので、
    // どちらかを超える id はどの台帳も持ったことのないエントリを名指している: 裁定は何も解決しない一方、上限の無い
    // トークンが受領記録・成果物・（偽造スレッドが一致すれば）返信本文にそのまま乗ってしまう。切り詰めではなく拒否 —
    // 切った id は別の id だからである（#9940 のレビュー、ラウンド 14）。綴りも正規（CANONICAL）でなければならない:
    // 形は先頭のゼロ（`R01-2`。`Number('01')` は 1）を許すが、発行されたエントリや投稿されたルートがそれを持つことは
    // なく、下流のすべての結合 — ゲートの fixedIds 集合、下の重複排除、スレッド照合のマップ — は生の文字列の等価比較
    // なので、そのような裁定はすべてのゲートを通り、何も退役させず、有効なままの `R1-2` の再投稿の横で二方向の拒否を
    // 無効化してしまった。共有トークンではなく「ここで」厳しくする（#9940 のレビュー、ラウンド 25）。
    const idRound = Number(id.slice(1).split('-')[0]);
    if (
      !/^R[1-9]\d*-[1-9]\d*$/.test(id) ||
      id.length > LEDGER_MAX_ID ||
      !Number.isSafeInteger(idRound) ||
      idRound < 1 ||
      idRound > LEDGER_MAX_ROUND
    ) {
      const canonical = canonicalLedgerId(id);
      throw new Error(
        canonical !== id && /^R[1-9]\d*-[1-9]\d*$/.test(canonical)
          ? `compose-review: ${at} spells its id non-canonically — ` +
            `${JSON.stringify(id)} carries leading zeros no ledger entry ` +
            `has; write ${canonical}.`
          : `compose-review: ${at} carries no ledger id — an id is at most ` +
            `${LEDGER_MAX_ID} characters and its round sits in ` +
            `1..${LEDGER_MAX_ROUND}; got ${JSON.stringify(id)}, which no ` +
            `ledger entry can carry.`,
      );
    }
    if (by !== undefined && typeof by !== 'string') {
      throw new Error(
        `compose-review: ${at}.by must be ONE non-empty line — it ` +
          `becomes the reply \`${id} fixed by <by>\` left in the resolved ` +
          `thread.`,
      );
    }
    // `by` is PROSE — what fixed the finding — never a finding: a leading
    // severity marker is machine grammar the reply would post verbatim
    // under attribution on, so it is stripped like every posted body
    // strips it (#9940 review, audit).
    // Trimmed FIRST: `severityOf` reads no marker off an indented line —
    // it is code there — but the cut below takes `prose.trim()` and the
    // reply builder trims again, so the indentation that made it code is
    // gone by the time it posts and the marker went out live under
    // attribution on, which is exactly what this strip exists to stop
    // (#9940 review, round 31 reverse audit).
    //
    // 日本語
    // `by` は「散文」— 何が指摘を直したか — であって指摘ではない: 先頭の重大度マーカーは機械用の文法で、帰属オンでは
    // 返信がそのまま投稿してしまうので、すべての投稿本文が除去するのと同じように除去する（#9940 のレビュー、監査）。
    // 「先に」トリムする: `severityOf` はインデントされた行からはマーカーを読まない — そこではコードだから — が、下の
    // 切り詰めは `prose.trim()` を取り、返信の構築処理も再びトリムするので、コードにしていたインデントは投稿時には
    // 消えており、マーカーが帰属オンで生きたまま出ていった。それこそこの除去が止めるために存在するものである
    // （#9940 のレビュー、ラウンド 31 のリバース監査）。
    const prose = by === undefined ? undefined : stripSeverityPrefix(by.trim());
    // `by` becomes the visible half of the reply — a clause that renders
    // as nothing (a bare HTML comment, a Cf run `trim` keeps, a bare
    // marker) posts `R<id> fixed by` with no account of what fixed it, on
    // the thread this same pass resolves; the body-Criticals boundary
    // already refuses the identical texts (#9940 review, round 14) —
    // through the EXIT projection, not the plain render test: `submit`
    // strips the reply through the attribution-off chain and the footer
    // strip before posting, and `rendersAsNothingAtExit` is the one
    // statement of what the exit empties (#9940 review, round 21).
    // Residue AHEAD of visible text stays admitted, like everywhere else.
    //
    // 日本語
    // `by` は返信の見える半分になる — 何も描画しない節（裸の HTML コメント、`trim` が残す Cf 文字の連続、裸のマーカー）
    // だと、同じパスが解決するスレッドに、何が直したかの説明なしの `R<id> fixed by` が投稿されてしまう。本文 Critical の
    // 境界はすでに同一のテキストを拒否している（#9940 のレビュー、ラウンド 14） — 単純な描画テストではなく「出口」の
    // 射影で: `submit` は投稿前に返信を帰属オフの連鎖とフッター除去に通し、出口が何を空にするかを述べる唯一の記述が
    // `rendersAsNothingAtExit` だからである（#9940 のレビュー、ラウンド 21）。見えるテキストの「前」にある残滓は、
    // 他の場所と同様に受け入れる。
    if (
      prose !== undefined &&
      (prose.trim() === '' ||
        /[\r\n\u2028\u2029]/.test(prose) ||
        rendersAsNothingAtExit(prose))
    ) {
      throw new Error(
        `compose-review: ${at}.by must be ONE non-empty line — it ` +
          `becomes the reply \`${id} fixed by <by>\` left in the resolved ` +
          `thread.`,
      );
    }
    // Two grammars a clause may not carry: the pipeline's own comment
    // marker (`<!-- qwen-review … -->`), which under attribution off
    // would end the posted reply and make presubmit read the fixed
    // ruling as a posted FINDING that carries its id — a re-post carrier
    // for an id the ruling just retired — and an unterminated HTML
    // comment, which swallows the attribution footer appended after the
    // clause (#9940 review, audit). Residue between visible text is
    // still admitted: a BALANCED comment is not either of these.
    // Both grammars are tested on the clause as written AND on what the
    // attribution-off exit posts (`stripReviewFooter(stripForUnattributedPost)`):
    // a forged footer span splitting `<!-` from `- qwen-review …` carried
    // no marker at the entry and posted one at the exit (#9940 review,
    // audit).
    //
    // 日本語
    // 節が持ってはならない文法が 2 つある: パイプライン自身のコメントマーカー（`<!-- qwen-review … -->`）— 帰属オフでは
    // 投稿される返信の末尾になり、presubmit が fixed 裁定を、その id を持つ投稿済みの「指摘」と読んでしまう（裁定が
    // 退役させたばかりの id の再投稿の運び手になる）— と、閉じない HTML コメント — 節の後に付け足される帰属フッターを
    // 飲み込む（#9940 のレビュー、監査）。見えるテキストの間の残滓は引き続き受け入れる: 「対になった」コメントは
    // どちらにも当たらない。
    // 両方の文法を、書かれたままの節と、帰属オフの出口が投稿するもの（`stripReviewFooter(stripForUnattributedPost)`）の
    // 両方で検査する: `<!-` と `- qwen-review …` を分割する偽造フッター範囲は、入口ではマーカーを持たず、出口では
    // マーカーを投稿した（#9940 のレビュー、監査）。
    for (const view of prose === undefined
      ? []
      : [prose, stripReviewFooter(stripForUnattributedPost(prose))]) {
      if (/<!--\s*qwen-review\b/i.test(view)) {
        throw new Error(
          `compose-review: ${at}.by carries the pipeline's comment-marker ` +
            `grammar (\`<!-- qwen-review\`) — the clause is prose, and the ` +
            `marker would make the posted reply read as a finding.`,
        );
      }
      if (opensUnclosedComment(view)) {
        throw new Error(
          `compose-review: ${at}.by opens an HTML comment it never closes — ` +
            `the opener would post as literal text in the thread.`,
        );
      }
    }
    if (seen.has(id)) return;
    seen.add(id);
    // Cut by code point, not UTF-16 unit: a slice landing inside a
    // surrogate pair would post a lone surrogate into the thread. The
    // cap is applied AFTER the gate, so the gate must run again on what
    // the cap left: a clause whose visible tail sat past the cap (forty
    // `&nbsp;` entities then `fixed it`, or a long comment ahead of the
    // text) passed the gate as written and sliced to invisible-only —
    // exactly the reply the gate refuses. That shape is the tool's own
    // cut, not the model's draft, so it degrades to a by-less ruling
    // (`R<id> fixed`) rather than refusing the round (#9940 review,
    // round 21). A cut that lands INSIDE a comment leaves a dangling
    // `<!--` that would swallow the footer — the cut retreats to before
    // that comment first (#9940 review, audit).
    //
    // 日本語
    // UTF-16 の単位ではなくコードポイントで切る: サロゲートペアの途中に落ちた切れ目は、孤立したサロゲートをスレッドに
    // 投稿してしまう。上限はゲートの「後」に適用されるので、上限が残したものに対してゲートを再実行しなければならない:
    // 見える末尾が上限の先にあった節（`&nbsp;` 実体 40 個の後に `fixed it`、またはテキストの前の長いコメント）は、
    // 書かれたままではゲートを通り、切ると見えないものだけになった — まさにゲートが拒否する返信である。その形は
    // モデルの起草ではなくツール自身の切断なので、ラウンドを拒否するのではなく `by` 無しの裁定（`R<id> fixed`）に
    // 劣化させる（#9940 のレビュー、ラウンド 21）。コメントの「中」に落ちた切れ目は、フッターを飲み込むぶら下がった
    // `<!--` を残すので — 切れ目をまずそのコメントの前まで後退させる（#9940 のレビュー、監査）。
    const points = prose === undefined ? undefined : [...prose.trim()];
    const cut = points !== undefined && points.length > FIXED_BY_MAX;
    let slicedBy =
      points === undefined ? undefined : points.slice(0, FIXED_BY_MAX).join('');
    // Both retreats belong to the CUT alone: an uncut clause passed the
    // gate whole, and its own trailing `<` (`compare with <`) is its prose
    // (#9940 review, audit 4).
    //
    // 日本語
    // どちらの後退も「切断」に限ったもの: 切っていない節はゲートを丸ごと通っており、その末尾の `<`（`compare with <`）は
    // その散文の一部である（#9940 のレビュー、監査 4）。
    if (slicedBy !== undefined && cut) {
      while (opensUnclosedComment(slicedBy)) {
        slicedBy = slicedBy.slice(0, slicedBy.lastIndexOf('<!--')).trimEnd();
      }
      // A cut that lands one to three characters into `<!--` leaves a
      // visible `<!-` / `<!` / `<` stub — retreat past it too.
      //
      // 日本語
      // `<!--` の 1〜3 文字目に落ちた切れ目は見える `<!-` / `<!` / `<` の切れ端を残す — それも越えて後退する。
      slicedBy = slicedBy.replace(/<(?:!-?)?$/, '').trimEnd();
    }
    // The marker grammar is tested AGAIN on what the cap left, on both
    // projections: a cut landing right after `qwen-review` inside a
    // `<!-- qwen-reviewer -->` the gate passed leaves the marker's opening
    // — and the exit projection can assemble it from a forged footer span
    // the cut split. That is the tool's own cut, so it degrades to a
    // by-less ruling like the invisible-only cut does (#9940 review,
    // audit 2).
    //
    // 日本語
    // 上限が残したものに対して、両方の射影でマーカー文法を「もう一度」検査する: ゲートが通した `<!-- qwen-reviewer -->`
    // の中で `qwen-review` の直後に落ちた切れ目はマーカーの開始を残す — そして出口の射影は、切れ目が分割した偽造フッター
    // 範囲からそれを組み立てうる。それはツール自身の切断なので、見えないものだけになる切断と同様に `by` 無しの裁定に
    // 劣化させる（#9940 のレビュー、監査 2）。
    if (
      slicedBy !== undefined &&
      [slicedBy, stripReviewFooter(stripForUnattributedPost(slicedBy))].some(
        (view) =>
          /<!--\s*qwen-review\b/i.test(view) || opensUnclosedComment(view),
      )
    ) {
      slicedBy = '';
    }
    out.push({
      id,
      ...(slicedBy === undefined ||
      slicedBy.trim() === '' ||
      rendersAsNothingAtExit(slicedBy)
        ? {}
        : { by: slicedBy }),
    });
  });
  return out;
}

/**
 * Two private-use characters absent from `haystack` — the placeholders the
 * inline-Suggestions clause renders as (see the render site). Undefined
 * when the text holds every private-use character, which no real body
 * does; the variant is then simply not offered.
 *
 * 日本語
 * `haystack` に含まれない私用領域（private-use）の文字 2 つ — インライン Suggestion の節が描画される際の
 * プレースホルダー（描画箇所を参照）。テキストがすべての私用領域文字を含む場合（現実の本文ではありえない）は
 * undefined で、その場合は変種を単に提供しない。
 */
function placeholderPair(
  haystack: string,
): { en: string; zh: string } | undefined {
  const free: string[] = [];
  for (let code = 0xe000; code <= 0xf8ff && free.length < 2; code++) {
    const ch = String.fromCharCode(code);
    if (!haystack.includes(ch)) free.push(ch);
  }
  return free.length === 2 ? { en: free[0]!, zh: free[1]! } : undefined;
}

/** The rendered body with each placeholder run replaced by the clause it stands for — a run the cut shortened by the clause's same-length prefix. （描画済み本文中の各プレースホルダーの連続を、それが表す節に置き換える — 切断で短くなった連続は、節の同じ長さの接頭辞にする） */
function restoreClause(
  rendered: string,
  sentinel: { en: string; zh: string },
  clause: { en: string; zh: string },
): string {
  return rendered
    .replace(new RegExp(`${sentinel.en}+`, 'g'), (run) =>
      clause.en.slice(0, run.length),
    )
    .replace(new RegExp(`${sentinel.zh}+`, 'g'), (run) =>
      clause.zh.slice(0, run.length),
    );
}

/** The rendered body with each placeholder run removed along with the space that joined it to its neighbour (both spaces collapse to one). （描画済み本文中の各プレースホルダーの連続を、隣とつないでいた空白と一緒に取り除く — 両側の空白は 1 つにまとめる） */
function dropClause(
  rendered: string,
  sentinel: { en: string; zh: string },
): string {
  const drop = (text: string, ch: string): string =>
    text.replace(new RegExp(`( ?)${ch}+( ?)`, 'g'), (_m, before, after) =>
      before !== '' && after !== '' ? ' ' : '',
    );
  return drop(drop(rendered, sentinel.en), sentinel.zh);
}

// 【補足】本文（body）組み立ての本体。composeReview() から呼ばれ、件数・各種上限・開示文・先送り一覧・
// 収束診断などを二言語（英語 + 中国語の折りたたみ）で組み立て、BODY_MAX_CHARS に収まるよう段階的に切り詰める。
// イベント（APPROVE / REQUEST_CHANGES / COMMENT）の決定もここで行う。
function composeReviewBody(
  input: ComposeReviewInput,
  cliVersion: string,
  attribution: boolean,
  prevRound: number,
  prevSrc0: number,
  reroute: { indices: number[]; entries: DeferredEntry[] } = {
    indices: [],
    entries: [],
  },
  /**
   * What the convergence diagnosis needs and this function cannot derive: the
   * previous round as the side file recovered it, and the posting floor this
   * round resolved to. Null in the direct-call tests that compose a body with
   * no PR history behind it.
   *
   * 日本語
   * 収束の診断が必要とし、この関数自身では導出できないもの: サイドファイルが復元した前ラウンドと、このラウンドが
   * 解決した投稿下限。PR の履歴無しに本文を組み立てる直接呼び出しのテストでは null。
   */
  convergence: {
    prev: PrevRound;
    floor?: 'c' | 'o';
    criticalFloorKind?: CriticalFloorKind;
    /**
     * The closures this round mints and this round's built work list — the
     * successor-chain check's two inputs (#9905), both computed by the
     * caller from the one `buildPostedLedger` build the marker stamps.
     * Absent in direct-call tests: the signal reads `[]` and stays silent.
     *
     * 日本語
     * このラウンドが発行するクローズと、このラウンドの構築済み作業リスト — 後継チェーン検査の 2 つの入力（#9905）で、
     * どちらも呼び出し側が、マーカーが刻むのと同じ一つの `buildPostedLedger` 構築物から計算する。直接呼び出しの
     * テストでは存在せず、信号は `[]` を読んで沈黙する。
     */
    closuresThisRound?: readonly LedgerClosure[];
    thisRoundFindings?: readonly LedgerFinding[];
    /**
     * Whether a re-post channel carried an element the recovered work list
     * cannot place — an entry bearing no id that list held. The caller's
     * closure mint fails closed over that state, and the `land-and-defer`
     * gate below rests on the identical absence inference, so it withholds
     * on it too — the same honesty leg, one consumer over.
     *
     * 日本語
     * 再投稿の経路が、復元した作業リストが位置付けられない要素 — そのリストが持っていた id を何も持たないエントリ —
     * を運んだかどうか。呼び出し側のクローズ発行はその状態でフェイルクローズし、下の `land-and-defer` ゲートも同一の
     * 「無いことからの推論」に依拠するので、同じく保留する — 同じ誠実さの条件を、隣の利用側にも。
     */
    repostUnidentified?: boolean;
    /**
     * Whether the CODE backstop enforces the floor this round reports. The
     * two readings differ by one thing — the reporting one folds an absent
     * floor to `auto` and the enforcement one does not — so under the
     * default configuration the prose posture engages while the backstop
     * fails open. That gap is a mechanism fact, not a loop fact.
     *
     * 日本語
     * このラウンドが報告する下限を、コードの安全網が強制しているかどうか。2 つの読みの違いは一点だけ — 報告側は
     * 無い下限を `auto` に畳み込み、強制側はしない — なので、既定の設定では散文の姿勢が発動する一方で安全網は
     * フェイルオープンする。その差は仕組みについての事実であって、ループについての事実ではない。
     */
    floorEnforcementEngaged?: boolean;
    /**
     * The floor resolved critical, and only the PLAN's own posture record
     * licensed it — the CLI-side arms could not reach the same answer
     * (#10136 round 23). The plan is CLI-written content behind a
     * MODEL-written path, so the round says which of the two licensed its
     * posting half rather than leaving it implied.
     *
     * 日本語
     * 下限が critical に解決され、それを許可したのが計画（PLAN）自身の姿勢記録「だけ」だった — CLI 側の分岐は同じ
     * 答えに達しなかった（#10136 ラウンド 23）。計画は CLI が書いた内容だがパスはモデルが書くので、ラウンドは暗黙に
     * せず、どちらが投稿側の半分を許可したかを述べる。
     */
    planOnlyFloorLicence?: boolean;
    /**
     * The flat-trend streak the floor's early trigger resolved to this
     * round (#9903). Read only by the deferral header: when the floor
     * engaged as `auto-signaled`, the header names the streak so an
     * engagement ahead of the round-6 schedule does not read as an
     * unexplained posture change.
     *
     * 日本語
     * 下限の早期トリガーがこのラウンドで解決した平坦傾向の streak（#9903）。先送りの見出しだけが読む: 下限が
     * `auto-signaled` として発動したとき、見出しが streak を名指すので、ラウンド 6 の予定より前の発動が説明の無い
     * 姿勢の変化に見えずに済む。
     */
    flatRounds?: number;
  } | null = null,
  /**
   * The non-convergence body Critical this round files, or null. Passed in
   * ready-made rather than computed here: the decision needs the side file's
   * streak, which the caller reads once for the whole compose.
   *
   * 日本語
   * このラウンドが起票する非収束の本文 Critical、または null。ここで計算せず出来上がったものを渡す: 判断には
   * サイドファイルの streak が必要で、呼び出し側が compose 全体のために一度だけ読むからである。
   */
  nonConvergence: string | null = null,
): ComposeReviewResult {
  // The posting set this body describes — `input` here is already the
  // post-enforcement one, so the count needs no second derivation and
  // cannot disagree with the marker's. Clamped AT THE ORIGIN through the
  // shared reader: every other site that reads a volume applies it, and the
  // one that did not was this count on its way to the terminal line, which
  // in the defensive over-cap case would have printed the raw number beside
  // a marker recording the capped one — the two-outputs-disagree failure
  // the shared reader's own docstring exists to prevent. `?? 0` is
  // unreachable for an array length; it keeps the type honest.
  //
  // 日本語
  // この本文が記述する投稿集合 — ここでの `input` はすでに強制後のものなので、件数に 2 回目の導出は要らず、
  // マーカーのものと食い違うこともない。共有の読み取り関数で「出所で」クランプする: 量を読む他のすべての箇所が
  // それを適用しており、しなかった唯一の箇所が端末の行へ向かうこの件数だった。防御的な上限超えのケースでは、
  // 上限で抑えた数を記録するマーカーの横に生の数を出力するところだった — 共有の読み取り関数自身の docstring が
  // 防ぐために存在する「2 つの出力が食い違う」失敗である。配列の長さに対して `?? 0` は到達不能で、型を正直に保つためのもの。
  const postedInline = volumeOf((input.draftedComments ?? []).length) ?? 0;
  const criticalsInline = toCount(input.criticalsInline, 'criticalsInline');
  const suggestionsInline = toCount(
    input.suggestionsInline,
    'suggestionsInline',
  );
  const bodyCriticals = ingestBodyCriticals(input.bodyCriticals);
  const suggestionsDiscarded = toCount(
    input.suggestionsDiscarded,
    'suggestionsDiscarded',
  );
  const suggestionsDroppedAsDuplicates = strippedList(
    input,
    'suggestionsDroppedAsDuplicates',
    attribution,
  );
  // A Critical marker in the deferral channel is RELOCATED, never fatal and
  // never deferred: it counts toward `C`, the event blocks, and the round
  // posts (a throw would lose the whole round — the round-5 doctrine). The
  // lookbehind spares hyphenated compounds ("non-Critical findings", the
  // SKILL's own phrasing); the residual false positive — a Suggestion title
  // literally opening `critical:` — costs one wrongly-blocking body entry
  // the next round rules on, not a lost round. The split lives in the
  // shared helper: the ledger marker performs the same one, so a relocated
  // blocker also rides the work list.
  // The Critical deferral licence is the ENFORCEMENT reading the caller
  // resolved (#10291); a direct-call compose with no history behind it
  // passes none, and none reads as "relocate" — the fail-toward-posting
  // direction every arm of the floor takes.
  //
  // 日本語
  // 先送り経路中の Critical マーカーは移し替え（RELOCATED）られ、致命的エラーにも先送りにもならない: `C` に数えられ、
  // イベントはブロックし、ラウンドは投稿される（例外を投げるとラウンド全体を失う — ラウンド 5 の原則）。後読み
  // （lookbehind）はハイフンでつないだ複合語（「non-Critical findings」、SKILL 自身の言い回し）を除外する。残る誤検知 —
  // 文字どおり `critical:` で始まる Suggestion のタイトル — の代償は、次のラウンドが裁定する誤ってブロックする本文
  // エントリ 1 件であって、ラウンドの喪失ではない。振り分けは共有ヘルパーにある: 台帳マーカーも同じ振り分けを行う
  // ので、移し替えたブロッカーも作業リストに乗る。
  // Critical の先送り許可は、呼び出し側が解決した強制側の読み（#10291）。履歴の無い直接呼び出しの compose は何も
  // 渡さず、何も無いことは「移し替え」と読む — 下限のすべての分岐がとる「投稿する側に倒す」方向。
  const {
    deferred: modelDeferred,
    relocated: relocatedCriticals,
    relocatedEntries,
    relocatedDeterministic,
  } = splitDeferralChannel(
    input.deferredSuggestions,
    convergence?.floorEnforcementEngaged === true,
  );
  // The floor-enforced reroutes join the model's deferrals AFTER the split:
  // they are constructed typed by this module's own code (see
  // `floorEnforcedReroute`), so routing them through the model-channel
  // validation would only add a throw path to entries that cannot be
  // malformed. Enforcement fires only under conditions where the deferral
  // licence below already holds, so the merge can never create an
  // unlicensed state that the model's own entries did not.
  //
  // NO cross-channel dedup, deliberately. An anchor-keyed identity —
  // (file, line) — cannot distinguish "the same finding riding both
  // channels" from "a different finding drafted at an anchor the model
  // also deferred", and collapsing the second loses a finding from every
  // posted surface: its inline comment leaves the posting set and its
  // constructed entry is absorbed by the collision. "A deferral silently
  // dropped is a finding lost" — between the two failure modes, a
  // duplicated public record (same finding listed once per channel,
  // visible, count-honest) is the cheap one, so the merge keeps every
  // entry from both channels. The enforced entries come FIRST: the
  // rendered list is capped at MAX_DEFERRED_SUGGESTION_LINES, and an
  // enforcement note pointing at a list that truncated away the entries
  // it names would be a disclosure contradicting its own record.
  // Criticals FIRST, in either channel (#10291): the rendered list is
  // capped at MAX_DEFERRED_SUGGESTION_LINES, and a deferred Critical's line
  // is the moved blocker's only published surface — the one that carries
  // its id across rounds — so it must never be the entry a round of twenty
  // rerouted Suggestions pushes past the cap. Within each class the
  // enforced entries still come before the model's, and the enforcement
  // note below counts what actually rendered.
  //
  // 日本語
  // 下限強制による付け替えは、振り分けの「後」にモデルの先送りに合流する: それらはこのモジュール自身のコードが
  // 型付きで構築したもの（`floorEnforcedReroute` を参照）なので、モデル経路の検証に通すのは、不正になりえない
  // エントリに例外の経路を足すだけである。強制は下の先送り許可がすでに成り立つ条件でしか発火しないので、合流が
  // モデル自身のエントリにも無かった無許可の状態を作ることはない。
  //
  // 経路をまたいだ重複排除は意図的に「しない」。アンカーをキーにした同一性 — (file, line) — では「同じ指摘が両方の
  // 経路に乗っている」と「モデルが先送りもしたアンカーで起草された別の指摘」を区別できず、後者を潰すとその指摘が
  // 投稿されるすべての面から失われる: そのインラインコメントは投稿集合を離れ、構築されたエントリは衝突に吸収される。
  // 「黙って落とされた先送りは失われた指摘」 — 2 つの失敗モードのうち、重複した公開記録（同じ指摘が経路ごとに 1 回
  // 載る。見えるし件数も正直）の方が安くつくので、合流は両方の経路のすべてのエントリを保つ。強制されたエントリを
  // 「先」に置く: 描画される一覧は MAX_DEFERRED_SUGGESTION_LINES で上限が課され、名指すエントリが切り捨てられた一覧を
  // 指す強制の注記は、自分の記録と矛盾する開示になってしまうからである。
  // どちらの経路でも Critical を「先」に（#10291）: 描画される一覧は上限で抑えられ、先送りされた Critical の行は
  // 移されたブロッカーの唯一の公開面 — ラウンドをまたいでその id を運ぶもの — なので、20 件の付け替えられた
  // Suggestion のせいで上限の外へ押し出されるエントリであってはならない。各クラス内では引き続き強制されたエントリが
  // モデルのものより先に来て、下の強制の注記は実際に描画されたものを数える。
  const isCriticalEntry = (e: DeferredEntry): boolean =>
    e.severity === 'Critical';
  const deferredSuggestions = [
    ...reroute.entries.filter(isCriticalEntry),
    ...modelDeferred.filter(isCriticalEntry),
    ...reroute.entries.filter((e) => !isCriticalEntry(e)),
    ...modelDeferred.filter((e) => !isCriticalEntry(e)),
  ];
  for (const stray of relocatedCriticals) {
    bodyCriticals.push(stray);
  }
  // The channel's OTHER precondition: deferring is only ever licensed by
  // the posture — `critical` at any round; `auto` from round 2 (the
  // code-age rule) and round 6 (the floor); `auto` beside the plan's own
  // fix-audit record (#10104); never an explicit `suggestion` (the
  // operator turned the posture off) and never round 1 of `auto` without
  // that record (no posture, no age reference). An unlicensed deferral
  // is a model mis-execution that would silently un-post findings — but
  // the response is a CAP, not a refusal: a thrown compose loses the
  // WHOLE round, Criticals included, and `prevRound` is a best-effort
  // side-file read
  // whose every failure mode returns 0 — a missing file at a true round 6
  // must degrade to a disclosed, uncertified verdict, never to no verdict
  // at all. The findings render; the cap keeps anything from certifying
  // past them; the anchor is withheld with every other cap. The shape check
  // stays a refusal — a floor that is not one of the three values is a
  // malformed state file, same as a NaN count.
  // A floor the module does not recognise — absent, null, or a
  // model-transcribed spelling drift ("Critical", "auto ", "") — is folded
  // into ONE state: unknown. It caps as unlicensed when a deferral list
  // exists and no fix-audit plan record licenses it (#10104 — the record
  // is the licence in that state, see `unlicensedDeferral`), fail-closed
  // and disclosed, and is inert when no list exists — a
  // refusal here would lose the whole round over a field that changes no
  // output on a zero-deferral run, the exact outcome the licence block is
  // written to avoid. Model-transcribed prose is not a NaN count.
  //
  // 日本語
  // 経路のもう一つの前提条件: 先送りを許可するのは常に姿勢だけ — 任意のラウンドでの `critical`、ラウンド 2 から
  // （コード年齢規則）とラウンド 6 から（下限）の `auto`、計画自身の fix-audit 記録を伴う `auto`（#10104）。明示的な
  // `suggestion`（運用者が姿勢をオフにした）や、その記録の無い `auto` のラウンド 1（姿勢も年齢の基準も無い）では
  // 決して許可されない。許可の無い先送りは、指摘を黙って投稿から外してしまうモデルの誤実行である — だが対応は拒否
  // ではなく「上限」: 例外を投げる compose は Critical も含めラウンド「全体」を失い、`prevRound` はベストエフォートの
  // サイドファイル読み取りで、その失敗モードはすべて 0 を返す — 本当のラウンド 6 でファイルが無い場合は、判定なしでは
  // なく、開示された認証なしの判定に劣化しなければならない。指摘は描画され、上限がそれらを越えて何かを認証することを
  // 防ぎ、アンカーは他のすべての上限と同様に保留される。形の検査は拒否のまま — 3 つの値のどれでもない下限は、NaN の
  // 件数と同じく不正な状態ファイルである。
  // モジュールが認識しない下限 — 無い、null、またはモデルが書き写した綴りの揺れ（"Critical"、"auto "、""）— は
  // 一つの状態「不明」に畳み込む。先送り一覧が存在し、それを許可する fix-audit の計画記録が無ければ（#10104 — その
  // 状態では記録が許可になる。`unlicensedDeferral` を参照）無許可として上限を課し、フェイルクローズして開示する。
  // 一覧が無ければ無効 — ここで拒否すると、先送りゼロの実行では出力を何も変えないフィールドのためにラウンド全体を
  // 失うことになり、まさに許可ブロックが避けるよう書かれている結果になる。モデルが書き写した散文は NaN の件数ではない。
  const floorRaw = normalizeSeverityFloor(input.severityFloor);
  const floorKnown =
    floorRaw === 'critical' || floorRaw === 'suggestion' || floorRaw === 'auto';
  const floorAbsent = !floorKnown;
  const severityFloor: 'critical' | 'suggestion' | 'auto' = floorKnown
    ? (floorRaw as 'critical' | 'suggestion' | 'auto')
    : 'auto';
  const cannotTell = ingestEntryList(
    input.cannotTellCriticals,
    'cannotTellCriticals',
  );
  const fixedFindings = ingestFixedFindings(input.fixedFindings);
  // The same gate in the same order: an entry the render leg would reduce
  // to nothing must fail the draft, not vanish — silently dropping it lifts
  // the `cannot-tell-existing-critical` cap and flips the verdict.
  //
  // 日本語
  // 同じゲートを同じ順序で: 描画側が何も無いものに縮めてしまうエントリは、消えるのではなく起草を失敗させなければ
  // ならない — 黙って落とすと `cannot-tell-existing-critical` の上限が外れ、判定がひっくり返る。
  for (const entry of cannotTell) {
    if (rendersAsNothingAtExit(entry)) {
      throw new Error(
        'compose-review: a cannot-tell entry renders as nothing ' +
          '(marker-only, empty comment, or otherwise invisible) — ' +
          "redraft it with the finding's description",
      );
    }
  }
  const uncoverable = toStringList(
    input.uncoverableChunks,
    'uncoverableChunks',
  );
  const unreviewed = toStringList(
    input.unreviewedDimensions,
    'unreviewedDimensions',
  );
  // The coverage-derived disclosures, kept STRUCTURAL ({subject, reason})
  // from the site that knows the boundary — reparsing the rendered prose for
  // it was the bug. `unreviewed` above stays what the caller wrote, verbatim.
  // The `public*` fields are the body's register (`Brief.publicLabel`, a
  // path-free reason); `subject`/`reason` stay the internal keys every dedup
  // and certification check below matches on.
  //
  // 日本語
  // カバレッジから導出した開示は、境界を知っている箇所で「構造化（{subject, reason}）」したまま保つ — 描画済みの
  // 散文を再解析してそれを得ていたのがバグだった。上の `unreviewed` は呼び出し側が書いたとおりのまま。`public*`
  // フィールドは本文の語り口（`Brief.publicLabel`、パスを含まない理由）であり、`subject`/`reason` は下のすべての
  // 重複排除と認証チェックが照合する内部キーのまま。
  const coverageEntries: Array<{
    subject: string;
    reason: string;
    publicSubject?: string;
    publicReason?: string;
    subjectZh?: string;
    reasonZh?: string;
  }> = [];
  // The budget-stop marker: when the reverse-audit round builder refused a
  // round on the review's time budget, it recorded the refusal beside the
  // prompt records. Synthesizing the disclosure from the marker makes the
  // verdict cap deterministic — the orchestrator's own copy of the entry
  // (the stderr instruction asks for one) is a courtesy to the terminal
  // reader, and a run that drops the sentence still cannot approve past a
  // truncated audit. Rendered STRUCTURAL, both languages, like every other
  // coverage entry — the orchestrator's compliant relay is byte-identical
  // canonical text, so the canonical-entry splice dedups it out and the two
  // channels never say it twice.
  // The marker's entry is tracked by reference: its relays are deduped by
  // the canonical-entry splice here, so the caller-echo filter below must NOT also
  // prefix-match on its `reverse audit` subject — that shadow silently
  // dropped every OTHER reverse-audit scope the orchestrator disclosed
  // (`reverse audit — chunk 2's auditor returned nothing substantive
  // twice`), in exactly the runs where a partial audit makes such scopes
  // likeliest.
  //
  // 日本語
  // 予算停止マーカー: リバース監査のラウンド構築処理がレビューの時間予算を理由にラウンドを拒否したとき、その拒否を
  // プロンプトの記録の横に記録した。マーカーから開示を合成することで、判定の上限が決定的になる — オーケストレーター
  // 自身のエントリの写し（stderr の指示がそれを求める）は端末の読み手への配慮にすぎず、その文を落とした実行でも
  // 打ち切られた監査を越えて承認することはできない。他のすべてのカバレッジエントリと同様に構造化して両言語で描画する
  // — オーケストレーターの準拠した中継はバイト単位で同一の正規テキストなので、正規エントリの切り取りがそれを重複排除し、
  // 2 つの経路が同じことを 2 回言うことはない。
  // マーカーのエントリは参照で追跡する: その中継はここで正規エントリの切り取りによって重複排除されるので、下の呼び出し
  // 側エコーのフィルタがその `reverse audit` という subject で接頭辞一致まで「してはならない」 — その影響で、
  // オーケストレーターが開示した「他の」リバース監査の範囲（`reverse audit — chunk 2's auditor returned nothing
  // substantive twice`）がすべて黙って落とされていた。しかも部分的な監査でそういう範囲が最も起こりやすい実行でまさに。
  /**
   * Entries the canonical-relay splice below removes from the rendered list.
   *
   * The splice exists so the body does not say the same gap twice, and it
   * matches entries CONTAINING a full canonical stop entry — verbatim relays
   * and prefix-reshaped ones alike ("step 5 — " ahead of the subject), which
   * the coverage prefix filter cannot see. An earlier match on the bare stop
   * PHRASE spliced more: an entry that merely mentioned the review time
   * budget in its free-form reason ("security — the review time budget ended
   * the round before the security relaunch returned evidence") was dropped
   * from the posted body, though it is exactly the line-coverage claim both
   * the author and the anchor decision must see. Such entries now stay in
   * `unreviewed` — rendered and capping. The spliced relays are kept here so
   * the decision can read the list AS DISCLOSED while the body renders the
   * structural stop line once.
   *
   * Collected rather than snapshotted: the deterministic gates push their own
   * machine-owed debts into `unreviewed` AFTER this point, and a snapshot
   * taken here would miss them — a round capped solely by an unlinted script
   * or an unwalked defect layer would classify as depth-only and anchor. The
   * decision therefore reads the LIVE list plus these.
   *
   * 日本語
   * 下の正規中継の切り取りが、描画される一覧から取り除くエントリ。
   *
   * 切り取りは本文が同じ欠落を 2 回言わないために存在し、完全な正規の停止エントリを「含む」エントリに一致する —
   * そのままの中継も、接頭辞で形を変えたもの（subject の前の「step 5 — 」）も。後者はカバレッジの接頭辞フィルタには
   * 見えない。以前の裸の停止「句」での一致はもっと多くを切り取った: 自由形式の理由でレビューの時間予算に触れただけの
   * エントリ（"security — the review time budget ended the round before the security relaunch returned evidence"）が
   * 投稿本文から落とされたが、それはまさに作者とアンカーの判断の両方が見なければならない行カバレッジの主張である。
   * そのようなエントリは今は `unreviewed` に残る — 描画され、上限を課す。切り取った中継はここに保持し、本文が構造化
   * された停止行を一度だけ描画する一方で、判断は一覧を「開示されたとおりに」読めるようにする。
   *
   * スナップショットではなく収集する: 決定的なゲートは機械が負う自身の債務をこの地点の「後」で `unreviewed` に
   * push するので、ここで取ったスナップショットはそれらを見逃す — lint されていないスクリプトや巡回されていない欠陥層
   * だけで上限がかかったラウンドが、深さのみに分類されアンカーしてしまう。だから判断は「生きた」一覧とこれらを読む。
   */
  const splicedForBudgetPhrase: string[] = [];
  // 停止の仕組みが発行するエントリそのもの — 免除される唯一の中継。機械自身の予算停止マーカーが存在する場合に
  // 限り null でない: 免除はマーカーに紐付いているので、背後にマーカーの無い停止らしい散文では何も得られない。
  /** The exact entries the stop machinery mints — the ONLY exempt relays.
   *  Non-null iff the machine's own budget-stop marker exists: the exemption
   *  is marker-anchored, so stop-shaped prose with no marker behind it buys
   *  nothing. */
  let canonicalStopEntries: Set<string> | null = null;
  let budgetEntry: (typeof coverageEntries)[number] | undefined;
  let roundCapStopped = false;
  if (input.planPath) {
    const stop = readBudgetStop(input.planPath);
    if (stop !== null) {
      canonicalStopEntries =
        stop.cause === 'round-cap'
          ? new Set([
              roundCapStopEntry(
                typeof stop.cap === 'number'
                  ? stop.cap
                  : LARGE_REVERSE_AUDIT_ROUNDS,
              ),
              roundCapStopEntryZh(
                typeof stop.cap === 'number'
                  ? stop.cap
                  : LARGE_REVERSE_AUDIT_ROUNDS,
              ),
            ])
          : new Set([
              budgetStopEntry(stop.round ?? undefined),
              budgetStopEntryZh(stop.round ?? undefined),
            ]);
      // A round-cap stop and a time-budget stop both cap the verdict, but
      // read differently. The marker's `cause` picks which pair of canonical
      // entries exists; an absent cause is a time stop, for markers written
      // before the cause field existed.
      //
      // 日本語
      // ラウンド上限による停止と時間予算による停止は、どちらも判定に上限を課すが読み方が異なる。マーカーの `cause` が
      // どちらの正規エントリの組が存在するかを選ぶ。cause が無ければ時間停止 — cause フィールドが存在する前に書かれた
      // マーカーのため。
      const isRoundCap = stop.cause === 'round-cap';
      // Corroborating text for the approach signal below. Read-only: the
      // entry keeps its existing coverage cap untouched, and this flag is
      // never a trigger on its own — only a clause appended when the signal
      // has already fired on rounds and growth.
      //
      // 日本語
      // 下のアプローチ信号の裏付けテキスト。読み取り専用: エントリは既存のカバレッジ上限をそのまま保ち、このフラグが
      // 単独でトリガーになることは決してない — 信号がラウンド数と増大ですでに発火したときに付け足す節にすぎない。
      roundCapStopped = isRoundCap;
      // Spliced on the FULL canonical entry text (both languages: the
      // exemption admits the Chinese pair as a compliant relay, so the
      // splice must retire it too, or the same gap renders twice beside the
      // structural stop line) — as a substring, because an orchestrator
      // relay arrives verbatim OR reshaped with a prefix ("step 5 — " ahead
      // of the subject), and the coverage prefix filter cannot see the
      // reshaped one. What the predicate must NOT be is the bare stop
      // PHRASE: that retired more than the relays — a genuine line-coverage
      // disclosure that merely mentions the budget in its free-form reason
      // ("security — the review time budget ended the round before the
      // security relaunch returned evidence") was dropped from the posted
      // body, and the module's contract is that a disclosed gap reaches the
      // author. Such entries now stay in `unreviewed` — rendered AND
      // capping. (The anchor DECISION below stays exact-text: a reshaped
      // relay spliced here still withholds, over-withholding being the safe
      // direction.)
      //
      // 日本語
      // 正規エントリの「全文」（両言語: 免除は中国語の組も準拠した中継として認めるので、切り取りもそれを退役させな
      // ければならない。さもないと同じ欠落が構造化された停止行の横に 2 回描画される）で、部分文字列として切り取る。
      // オーケストレーターの中継はそのままか、接頭辞で形を変えて（subject の前の「step 5 — 」）届き、カバレッジの
      // 接頭辞フィルタには形を変えた方が見えないからである。述語が裸の停止「句」であっては「ならない」: それは中継以上の
      // ものを退役させた — 自由形式の理由で予算に触れただけの本物の行カバレッジの開示（上の例）が投稿本文から落とされた
      // が、モジュールの約束は開示された欠落が作者に届くことである。そのようなエントリは今は `unreviewed` に残る —
      // 描画され「かつ」上限を課す。（下のアンカーの判断は完全一致のまま: ここで切り取った形を変えた中継も保留させる。
      // 過剰な保留は安全な方向だからである。）
      const entries = [...canonicalStopEntries];
      for (let i = unreviewed.length - 1; i >= 0; i--) {
        if (entries.some((c) => unreviewed[i].includes(c))) {
          splicedForBudgetPhrase.push(unreviewed[i]);
          unreviewed.splice(i, 1);
        }
      }
      budgetEntry = isRoundCap
        ? roundCapStopDisclosure(
            typeof stop.cap === 'number'
              ? stop.cap
              : LARGE_REVERSE_AUDIT_ROUNDS,
          )
        : budgetStopDisclosure(stop.round ?? undefined);
      coverageEntries.push(budgetEntry);
    }
  }
  // The fixes for the gaps above, for stderr — never for the body. The gap says
  // what the review cannot certify, to the PR author; the remediation names the
  // command that repairs it, to the orchestrator. #7012's public body was fourteen
  // lines of the second register posted to the first reader.
  //
  // 日本語
  // 上の欠落の修正方法は stderr 用 — 本文用ではない。欠落はレビューが何を認証できないかを PR 作者に言い、修正方法は
  // それを直すコマンドをオーケストレーターに名指す。#7012 の公開本文は、2 つ目の語り口の 14 行を 1 人目の読み手に
  // 投稿してしまった。
  const remediation: string[] = [];
  const waivedFixes: string[] = [];
  // Budget-gap disclosures from the coverage report — the checks agents said
  // their soft tool budget cut short. A DISCLOSURE channel, deliberately not
  // a cap: these render in the body's "Not reviewed" section mechanically
  // (so a disclosed gap reaches the author whether or not the orchestrator
  // relays it), while judging which gaps name an incomplete REQUIRED trace —
  // and so belong in `unreviewedDimensions`, which caps — stays the
  // orchestrator's ruling, exactly as the skill's Step 3D writes it. Capping
  // on every gap here would make the soft ceiling hard: any large diff's
  // routine budget stop would forbid an Approve the review otherwise earned.
  //
  // 日本語
  // カバレッジレポートからの予算の欠落の開示 — エージェントが、ソフトなツール予算で打ち切られたと言ったチェック。
  // 意図的に上限ではなく「開示」の経路: これらは本文の「Not reviewed」節に機械的に描画される（オーケストレーターが
  // 中継するかどうかにかかわらず、開示された欠落が作者に届くように）一方、どの欠落が不完全な「必須」トレースを
  // 名指し、したがって上限を課す `unreviewedDimensions` に属するかの判断は、スキルの Step 3D が書くとおり
  // オーケストレーターの裁定のまま。ここですべての欠落に上限を課すとソフトな天井がハードになる: 大きな差分の
  // いつもの予算停止が、レビューが本来得た Approve を禁じてしまう。
  const budgetGapNotes: Array<{ agent: string; gaps: string[] }> = [];
  // Certified agent results recovered from an interrupted earlier attempt
  // (a resumed run). Informational, NEVER capping: recovered work is counted
  // AS reviewed, so it must not ride `coverageEntries` — an entry there caps
  // the verdict and renders under "Not reviewed:", the exact opposite of the
  // fact. Rendered as its own disclosed-but-not-capping block below.
  //
  // 日本語
  // 中断された以前の試行から回収した、認証済みのエージェント結果（再開された実行）。情報のみで、決して上限を課さない:
  // 回収した作業はレビュー済み「として」数えるので、`coverageEntries` に乗せてはならない — そこにあるエントリは判定に
  // 上限を課し「Not reviewed:」の下に描画される。事実とまったく逆である。下で、開示するが上限は課さない独自の
  // ブロックとして描画する。
  let recoveredFromPriorAttempt = 0;
  // Sibling caps MAX_DIMENSIONS and MAX_NOTES bound their lists for the
  // same reason; this bounds the one budget-gap sentence.
  //
  // 日本語
  // 兄弟の上限 MAX_DIMENSIONS と MAX_NOTES も同じ理由で一覧を抑えている。これは予算の欠落の 1 文を抑える。
  const MAX_BUDGET_GAP_LINES = 5;
  // FIX lines are commands. `<plan>` was a placeholder a reader had to notice
  // and fill; pasted literally it parses as a shell redirection. The run KNOWS
  // its plan path — substitute it, and leave only the selectors (`<id>`, `<r>`)
  // that genuinely vary per agent, resolvable from the labels alongside.
  // Shell-quoted: a workspace path containing a space would otherwise split
  // the copy-pasted repair at the space, and a bare '…' wrap broke on embedded
  // apostrophes instead. (`<plan>` stays bare — a placeholder, not a path.)
  //
  // 日本語
  // FIX 行はコマンドである。`<plan>` は読み手が気付いて埋めなければならないプレースホルダーで、そのまま貼り付けると
  // シェルのリダイレクトとして解析される。実行は自分の計画パスを「知っている」ので、それを代入し、エージェントごとに
  // 本当に変わるセレクタ（`<id>`、`<r>`）だけを残す。それらは横のラベルから解決できる。シェル用にクォートする:
  // 空白を含むワークスペースのパスは、そうしないとコピー&ペーストした修復コマンドを空白で分割してしまい、裸の '…'
  // での囲みは埋め込まれたアポストロフィで壊れた。（`<plan>` は裸のまま — パスではなくプレースホルダーだから。）
  const planRef = input.planPath ? shellQuotePath(input.planPath) : '<plan>';

  // Coverage is shown, not asserted. Whatever the caller listed by hand, the
  // report's own gaps are added to it — a run cannot approve past a chunk nobody
  // receipted or an agent that returned nothing, and it cannot do so by leaving
  // the lists empty.
  // Separate from `uncoverable`. The uncoverable renderer explains the gap as
  // "a line there exceeds the read limit", which is true of an uncoverable chunk
  // and a fabrication about a chunk nobody receipted. The public body would give
  // the author a false cause.
  //
  // 日本語
  // カバレッジは主張するのではなく示す。呼び出し側が手で何を列挙していても、レポート自身の欠落がそこに足される —
  // 実行は、誰も受領記録を出していないチャンクや何も返さなかったエージェントを越えて承認できず、一覧を空にすることで
  // それをすることもできない。
  // `uncoverable` とは別。uncoverable の描画処理は欠落を「そこにある行が読み取り上限を超えている」と説明するが、それは
  // カバーできないチャンクには真でも、誰も受領記録を出していないチャンクについては作り話になる。公開本文が作者に
  // 誤った原因を伝えてしまう。
  const missingReceipts: number[] = [];
  // Declarations of an unreadable line from records whose chunk id the plan
  // does not carry (`coverage.ts` — `unplannedDeclarations`). The same fact as
  // an `uncoverable` entry and the same cap, kept apart because the id is not
  // a chunk of this plan: rendered through the chunk translation it was
  // counted as a section of the author's diff.
  //
  // 日本語
  // 計画が持たないチャンク id を持つ記録からの、読めない行の宣言（`coverage.ts` — `unplannedDeclarations`）。
  // `uncoverable` エントリと同じ事実で同じ上限だが、id がこの計画のチャンクではないので分けておく: チャンクの
  // 変換を通して描画すると、作者の差分の一節として数えられてしまった。
  const unplannedDeclared: number[] = [];

  // The plan's chunk→files table and the chunks somebody demonstrably read,
  // for the body renderer and the opener. Empty when no plan could be used —
  // `describeChunkGap` then counts against nothing, and the opener's
  // zero-certified test falls to the `coverage` disclosure instead.
  //
  // 日本語
  // 計画のチャンク→ファイル表と、誰かが読んだことを示せるチャンク。本文描画と導入部のためのもの。使える計画が
  // 無ければ空 — その場合 `describeChunkGap` は何に対しても数えず、導入部の「認証ゼロ」テストは代わりに `coverage`
  // の開示に回る。
  let plannedChunks: Array<{ id: number; files: string[] }> = [];
  let coveredChunks: number[] = [];

  // The deterministic script-lint gate. `compose-review` is the authority here:
  // it reads the report the orchestrator's `qwen review script-lint` step wrote
  // and turns it into the verdict itself, so neither the existence of a blocker
  // nor its severity depends on a model. A finding on a changed line (above
  // cosmetic `style`) is a pre-confirmed `[lint]` Critical; an uninstalled or
  // crashed checker is unreviewed scope; and — the proof it ran — a diff that
  // carries an executable script but has no readable report is itself unreviewed
  // (fail closed). The report path is derived from the plan, not the input JSON a
  // model wrote, and the plan decides whether the lint was owed.
  // The gate's own body Criticals are deterministic by PROVENANCE — `scriptLintGate`
  // ran the linter — so they never need a verifier. Track them as a SEPARATE list
  // rather than mix them into the model's criticals and subtract a COUNT: a count
  // subtraction misfires when a model claim happens to carry a `[build]`/`[test]`/
  // `[probe]` tag (filtered out before the subtract) or a gate finding's own text
  // contains one, erasing an unrelated claim's verification requirement. Identity,
  // not arithmetic, decides provenance.
  //
  // The gate runs BEFORE that capture, and its regenerated claims are used to
  // drop the model's re-posts of them first. Dropping them later would leave
  // the re-post out of the body while `modelBodyCriticals` still counted it
  // toward `criticalsNeedingVerify` — a blocker the linter proved would go on
  // pulling the unverified cap through a copy that no longer posts.
  // The decided-stop re-rule grant — validated fail-closed BEFORE any floor
  // is skipped. See ComposeReviewInput.stopReRule for the contract; every
  // refusal here THROWS rather than degrading to the regular floors, because
  // running transcript floors over a stop state composes garbage caps and
  // the orchestrator needs the actual reason.
  // The granted dispositions, captured for the body↔disposition
  // cross-check below — that check runs over the FINAL body set, after the
  // deferral channel's relocation push and the gate-repost dedup, so the
  // grant records the rulings and the check binds them to what posts.
  //
  // 日本語
  // 決定的な script-lint ゲート。ここでは `compose-review` が権威である: オーケストレーターの `qwen review script-lint`
  // ステップが書いたレポートを読み、それを自ら判定に変えるので、ブロッカーの存在も重大度もモデルに依存しない。変更
  // された行上の指摘（見た目だけの `style` より上）は事前確認済みの `[lint]` Critical、未インストールやクラッシュした
  // チェッカーは未レビューの範囲、そして — 実行された証拠として — 実行可能スクリプトを含むのに読めるレポートが無い
  // 差分はそれ自体が未レビュー（フェイルクローズ）。レポートのパスはモデルが書いた入力 JSON ではなく計画から導出し、
  // lint が必要だったかどうかも計画が決める。
  // ゲート自身の本文 Critical は「出所（PROVENANCE）」によって決定的 — `scriptLintGate` がリンターを実行した — ので、
  // 検証者を必要としない。モデルの Critical に混ぜて「件数」を引くのではなく、「別の」リストとして追跡する: 件数の
  // 引き算は、モデルの主張がたまたま `[build]`/`[test]`/`[probe]` タグを持つ（引き算の前に除外される）か、ゲートの
  // 指摘自身のテキストがそれを含むと誤作動し、無関係な主張の検証要件を消してしまう。出所を決めるのは算術ではなく同一性。
  //
  // ゲートはその取り込みより「前」に走り、その再生成したクレームを使ってモデルによるそれらの再投稿を先に落とす。後で
  // 落とすと、`modelBodyCriticals` がそれを `criticalsNeedingVerify` に数えたまま本文から再投稿が外れることになる —
  // リンターが証明したブロッカーが、もはや投稿されない写しを通して未検証の上限を引き続き引き込んでしまう。
  // 決定済み停止の再裁定の付与 — どの下限を飛ばすよりも「前」に、フェイルクローズで検証する。約束は
  // ComposeReviewInput.stopReRule を参照。ここでの拒否はすべて、通常の下限に劣化するのではなく例外を投げる。停止状態に
  // 対してトランスクリプトの下限を走らせると無意味な上限が組み立てられ、オーケストレーターには実際の理由が必要だからである。
  // 付与された裁定は下の本文↔裁定の突き合わせのために取っておく — その検査は「最終的な」本文集合（先送り経路の
  // 移し替えの push とゲート再投稿の重複排除の後）に対して走るので、付与は裁定を記録し、検査がそれを投稿されるものに結び付ける。
  const stopRulings = new Map<string, string>();
  // The titles the ledger recorded under each open Critical id, captured
  // inside the grant below for the body↔disposition cross-check: a
  // re-assertion binds by CONTENT against them, not by id alone.
  //
  // 日本語
  // 台帳が各未解決 Critical の id の下に記録したタイトル。下の付与処理の中で、本文↔裁定の突き合わせのために取っておく:
  // 再主張は id だけでなく「内容」でそれらと結び付けられる。
  const ledgerTitles = new Map<string, string>();
  // Re-assertions the id binding admitted but no recorded title vouched
  // for — they lose the verify-floor exemption below, and (on a granted
  // stop, where no tool ran this round) a deterministic tag on one is
  // prose, not provenance, so it loses the deterministic exception too.
  //
  // 日本語
  // id の結び付けは認めたが、記録されたタイトルが保証しなかった再主張 — 下の検証下限の免除を失い、（このラウンドで
  // ツールが一切走っていない付与済みの停止では）そこに付いた決定的タグは出所ではなく散文なので、決定的の例外も失う。
  let unvouchedReAssertions = 0;
  let unvouchedTaggedReAssertions = 0;
  let unvouchedRelocatedDeterministic = 0;
  // The granted plan's own target, kept for the post-bind sidecar consume —
  // re-reading the plan there would be the second read the snapshot
  // doctrine exists to avoid.
  //
  // 日本語
  // 付与された計画自身のターゲット。結び付け後のサイドカー消費のために保持する — そこで計画を読み直すと、スナップ
  // ショットの原則が避けるために存在する 2 回目の読み込みになる。
  let grantedStopTarget: string | null = null;
  // 【補足】即時実行関数（IIFE）で「決定済み停止の再裁定」を付与するかを判定する。戻り値 true/false、不正なら例外。
  // 付与されると、エージェントが走っていないラウンドとして transcript 系の下限が免除される。
  const stopReRuleGranted = (() => {
    // Model-written state: the declared type promises an object, the file
    // on disk can hand anything — a `null` here must be the designed
    // refusal, never a bare TypeError off a property read.
    //
    // 日本語
    // モデルが書いた状態: 宣言された型はオブジェクトを約束するが、ディスク上のファイルは何でも渡しうる — ここでの
    // `null` は、プロパティ読み取りで生の TypeError を出すのではなく、設計どおりの拒否にしなければならない。
    const srrRaw: unknown = input.stopReRule;
    // ONE plan read and ONE cache read for the whole grant — the fence's
    // hash and the completeness check's enumeration are projections of the
    // same snapshot, so nothing can move between certification and use.
    //
    // 日本語
    // 付与全体で計画の読み込み 1 回、キャッシュの読み込み 1 回 — フェンスのハッシュと完全性チェックの列挙は同じ
    // スナップショットの射影なので、認証と使用の間に何も動けない。
    const snap = readStopSnapshot(input.planPath);
    if (srrRaw === undefined) {
      // A decided stop composes ONLY through its re-rule: a stop plan
      // walked through the regular floors would mint a non-blocking
      // verdict over a ledger nobody re-ruled, and `run.ts` would read it
      // as this round's completion — exit 0 over the standing blockers.
      //
      // 日本語
      // 決定済みの停止は再裁定を通してしか compose しない: 停止の計画を通常の下限で歩かせると、誰も再裁定していない
      // 台帳の上でブロックしない判定を発行してしまい、`run.ts` はそれをこのラウンドの完了と読む — 有効なブロッカーが
      // 残っているのに終了コード 0。
      if (snap.reason !== null) {
        throw new Error(
          `compose-review refused: the plan carries a decided stop ` +
            `('${snap.reason}') but no stopReRule — a decided stop ` +
            'composes only through its re-rule.',
        );
      }
      return false;
    }
    if (
      srrRaw === null ||
      typeof srrRaw !== 'object' ||
      Array.isArray(srrRaw)
    ) {
      throw new Error(
        'stopReRule refused: stopReRule must be an object carrying ' +
          'dispositions — one entry per open ledger Critical.',
      );
    }
    const srr = srrRaw as { dispositions?: unknown };
    if (!Array.isArray(srr.dispositions)) {
      throw new Error(
        'stopReRule.dispositions must be an array — one entry per open ' +
          'ledger Critical.',
      );
    }
    if (criticalsInline > 0) {
      throw new Error(
        'stopReRule refused: inline Criticals cannot ride a stop re-rule — ' +
          'a granted stop re-asserts only ledger ids a previous full round ' +
          'verified, and no verifier ran this round.',
      );
    }
    // The floor's reroute and the model's own deferral channel are the same
    // hole from two sides: a Critical riding either leg posts in the body's
    // deferral list without ever reaching the body↔disposition bind. On a
    // stop round nothing new was reviewed, so a deferral-channel Critical
    // can only be a rerouted draft or a claim the bind cannot reach —
    // refuse both, before any floor is skipped.
    //
    // 日本語
    // 下限の付け替えとモデル自身の先送り経路は、2 方向から見た同じ穴である: どちらかに乗った Critical は、本文↔裁定の
    // 結び付けに届かないまま本文の先送り一覧に投稿される。停止ラウンドでは何も新しくレビューされていないので、
    // 先送り経路の Critical は付け替えられた起草か、結び付けが届かないクレームでしかありえない — どの下限を飛ばすより
    // 前に、両方を拒否する。
    if (
      reroute.entries.some((e) => e.severity === 'Critical') ||
      modelDeferred.some((e) => e.severity === 'Critical')
    ) {
      throw new Error(
        'stopReRule refused: a Critical rides the deferral channel — every ' +
          'Critical on a stop re-rule must be a bound re-assertion in ' +
          'bodyCriticals, and the deferral channel is not bound.',
      );
    }
    const stopReason = snap.reason;
    if (stopReason === null) {
      throw new Error(
        'stopReRule refused: the plan carries no nothingToReview decision — ' +
          'a full round takes the regular floors, never the stop re-rule.',
      );
    }
    // Object.hasOwn, never a bare read: the reason arrives through
    // model-written plan state, and a prototype-chain key (`__proto__`,
    // `constructor`) resolves through the table's prototype instead of
    // undefined — the refusal must name the reason, not throw a TypeError.
    //
    // 日本語
    // 裸の読み取りではなく Object.hasOwn を使う: 理由はモデルが書いた計画の状態を通して届き、プロトタイプチェーン上の
    // キー（`__proto__`、`constructor`）は undefined ではなく表のプロトタイプ経由で解決されてしまう — 拒否は TypeError を
    // 投げるのではなく理由を名指さなければならない。
    // 【補足】プロトタイプ汚染（prototype pollution）系の入力への対策。Java の Map と違い、JS の素のオブジェクトは継承したキーも引けてしまう。
    const allowedRulings = Object.hasOwn(STOP_REASON_RULINGS, stopReason)
      ? STOP_REASON_RULINGS[stopReason]
      : undefined;
    if (allowedRulings === undefined) {
      throw new Error(
        `stopReRule refused: unknown stop reason '${stopReason}' — the ` +
          'grant fails closed on a reason it cannot rule.',
      );
    }
    const fenceRefusal = stopSidecarFenceRefusal(snap, stopReason, input.env);
    if (fenceRefusal !== null) {
      throw new Error(`stopReRule refused: ${fenceRefusal}`);
    }
    const ledger = openLedgerCriticalEntries(snap);
    if (ledger === null) {
      throw new Error(
        'stopReRule refused: the ledger the plan names cannot be read — a ' +
          're-rule whose baseline is unreadable cannot be shown complete.',
      );
    }
    const ledgerFiles = new Map<string, string>();
    for (const e of ledger) {
      if (e.title !== undefined) ledgerTitles.set(e.id, e.title);
      if (e.file !== undefined) ledgerFiles.set(e.id, e.file);
    }
    for (const dRaw of srr.dispositions as unknown[]) {
      const d = dRaw as { id?: unknown; ruling?: unknown } | null;
      if (
        typeof d?.id !== 'string' ||
        d.id === '' ||
        !['still-stands', 'fixed', 'superseded'].includes(d?.ruling as string)
      ) {
        throw new Error(
          'stopReRule refused: every disposition needs an id and a ruling ' +
            'of still-stands, fixed, or superseded.',
        );
      }
      // The grant keys join the claim ids the readback canonicalizes, so
      // they are canonical too — a disposition copied from a padded-id
      // cache binds; two spellings of one id are a duplicate (#9940
      // review, round 28).
      //
      // 日本語
      // 付与のキーは読み戻しが正規化するクレーム id と結合されるので、これも正規化する — 先頭ゼロ付きの id のキャッシュ
      // からコピーした裁定も結び付き、一つの id の 2 通りの綴りは重複になる（#9940 のレビュー、ラウンド 28）。
      const id = canonicalLedgerId(d.id);
      if (stopRulings.has(id)) {
        throw new Error(
          `stopReRule refused: duplicate disposition for ${d.id}` +
            (id === d.id ? '' : ` (${id})`) +
            '.',
        );
      }
      stopRulings.set(id, d.ruling as string);
    }
    const ledgerSet = new Set(ledger.map((e) => e.id));
    for (const id of ledgerSet) {
      if (!stopRulings.has(id)) {
        throw new Error(
          `stopReRule refused: open ledger Critical ${id} has no ` +
            'disposition — a blocker cannot be dropped by omitting its row.',
        );
      }
    }
    for (const id of stopRulings.keys()) {
      if (!ledgerSet.has(id)) {
        throw new Error(
          `stopReRule refused: disposition ${id} matches no open ledger ` +
            'Critical — a ruling cannot invent its subject.',
        );
      }
    }
    for (const [id, ruling] of stopRulings) {
      if (!allowedRulings.includes(ruling)) {
        throw new Error(
          `stopReRule refused: ${id} is ruled ${ruling} under ` +
            `${stopReason} — ${STOP_REASON_REFUSAL[stopReason]}.`,
        );
      }
      // `scope-emptied` licences `superseded` as a DEDUCED ruling, and the
      // deduction's input is the capture-published split: the cited file's
      // membership in `supersededPaths`. A ruling is only deduced when the
      // machine reads the deduction's input — a `superseded` whose cited
      // file the capture did not name as superseded (or whose row records
      // no file at all) is a judgement wearing a deduction's licence.
      // `clean-tree` is the JUDGED stop; its `superseded` needs no split.
      //
      // 日本語
      // `scope-emptied` は `superseded` を「導出された」裁定として許可し、その導出の入力はキャプチャが公開した分割 —
      // 引用されたファイルが `supersededPaths` に含まれるか — である。裁定が導出されたと言えるのは、機械が導出の入力を
      // 読む場合だけ — キャプチャが superseded と名指していないファイルを引用する（あるいは行にファイルの記録が全く
      // 無い）`superseded` は、導出の許可をまとった判断である。`clean-tree` は「判断する」停止で、その `superseded` に
      // 分割は要らない。
      if (ruling === 'superseded' && stopReason === 'scope-emptied') {
        const cited = ledgerFiles.get(id);
        if (cited === undefined || !snap.supersededPaths.includes(cited)) {
          throw new Error(
            `stopReRule refused: ${id} is ruled superseded but ` +
              (cited === undefined
                ? 'the ledger records no file for it'
                : `its cited file '${cited}' is not in the plan's ` +
                  'supersededPaths') +
              ' — a deduced supersession must read its deduction from the ' +
              "capture's published split.",
          );
        }
      }
    }
    grantedStopTarget = snap.target;
    // The body↔disposition cross-check is NOT here: it runs below, over the
    // final local body set. Relocation pushes entries after this point and
    // ingest transforms them, so a check over the raw input missed both.
    //
    // 日本語
    // 本文↔裁定の突き合わせはここでは「ない」: 下で、最終的なローカルの本文集合に対して走る。移し替えはこの地点の後で
    // エントリを push し、取り込みがそれらを変換するので、生の入力に対する検査は両方を見逃していた。
    return true;
  })();
  const gate =
    input.planPath && !stopReRuleGranted
      ? scriptLintGate(input.planPath, input.lintDiffPath)
      : { criticals: [], unreviewed: [], disclosed: [] };
  const ownAfterGateDedup = withoutGateReposts(bodyCriticals, gate.criticals);
  bodyCriticals.length = 0;
  bodyCriticals.push(...ownAfterGateDedup);
  const modelBodyCriticals = [...bodyCriticals]; // input's, captured before the gate （ゲート前に取っておいた入力側の分）
  // Disclosed-but-non-capping notes from the gate (a deferred checker). Rendered
  // in the body on every verdict, but never fed into the cap. Bilingual pairs —
  // see `scriptLintGate` for why this channel can afford a real translation.
  //
  // 日本語
  // ゲートからの、開示するが上限は課さない注記（先送りされたチェッカー）。どの判定でも本文に描画するが、上限には
  // 決して入れない。二言語の組 — この経路が本物の翻訳を用意できる理由は `scriptLintGate` を参照。
  const gateDisclosed: Array<{ en: string; zh: string }> = [];
  // Test Plan rulings. Disclosed on every verdict and counted toward nothing —
  // see `testPlanGate` for why this one neither blocks nor caps.
  //
  // 日本語
  // Test Plan の裁定。どの判定でも開示し、何にも数えない — これがブロックも上限もしない理由は `testPlanGate` を参照。
  const testPlanNotes: string[] = [];
  // Repository proof boundaries are also disclosures, not findings or permanent
  // approval caps. The first schema has no validated evidence channel that could
  // resolve one after a specialist inspects it, so capping here would make every
  // affected review impossible to approve.
  //
  // 日本語
  // リポジトリの証明の境界も、指摘や恒久的な承認の上限ではなく開示である。最初のスキーマには、専門家が調べた後に
  // それを解決できる検証済みの証拠経路が無いので、ここで上限を課すと、影響を受けるすべてのレビューが承認不能になる。
  const repositoryContextNotes: string[] = [];
  if (stopReRuleGranted) {
    // No agents ran: the round IS the capture's stop decision plus the
    // orchestrator's re-rule of the open ledger. Disclosed on every verdict
    // so the body says what kind of round this was — through its OWN block
    // (`stopRoundBlock` below), never `gateDisclosed`: that channel's one
    // renderer wraps every entry in "Not fully linted (tool limitation…)",
    // and a round kind is not a linting gap.
    // The body↔disposition cross-check, over the FINAL local set — the
    // ingested entries plus the deferral channel's relocated Criticals,
    // past the gate-repost dedup — because that set is what the body posts.
    // Ids bind PER ENTRY through the claim head's own leading token — the
    // same readback the ledger builder applies — never by substring over
    // the joined text: a prefix collision (`R1-1` ⊂ `R1-10`) or a sibling
    // id quoted inside another entry's prose is not a re-assertion. The
    // relocated leg reads the TYPED entry's title because its rendered
    // line wraps the claim where no readback reaches.
    //
    // 日本語
    // エージェントは走っていない: このラウンドは、キャプチャの停止判断と、オーケストレーターによる未解決台帳の再裁定そのもの。
    // どの判定でも開示し、本文がどんな種類のラウンドだったかを言えるようにする — `gateDisclosed` ではなく「独自の」ブロック
    // （下の `stopRoundBlock`）を通して: その経路の唯一の描画処理はすべてのエントリを「Not fully linted (tool limitation…)」で
    // 包むが、ラウンドの種類は lint の欠落ではない。
    // 本文↔裁定の突き合わせを「最終的な」ローカル集合 — 取り込んだエントリと先送り経路で移し替えた Critical、ゲート再投稿の
    // 重複排除後 — に対して行う。その集合こそ本文が投稿するものだからである。id は、連結したテキストに対する部分文字列ではなく、
    // クレームの先頭の最初のトークン — 台帳構築処理が適用するのと同じ読み戻し — を通して「エントリごとに」結び付ける:
    // 接頭辞の衝突（`R1-1` ⊂ `R1-10`）や、別のエントリの散文中で引用された兄弟の id は再主張ではない。移し替えの経路は
    // 「型付き」エントリのタイトルを読む。描画された行は、読み戻しの届かない形でクレームを包んでいるからである。
    const stillStands = new Set<string>();
    for (const [id, ruling] of stopRulings) {
      if (ruling === 'still-stands') stillStands.add(id);
    }
    const carriedIds = new Set<string>();
    // A re-assertion binds by CONTENT, not by id alone: the claim title
    // read back from the entry must equal the title the ledger recorded
    // under that id — the SKILL's verbatim re-assertion contract makes
    // the equality exact. An id alone would let a brand-new claim wear a
    // verified id's exemption. An entry the ledger recorded no title for
    // keeps its id binding but loses the verify-floor exemption below —
    // returned to the caller, because the relocated leg must also strip
    // such an entry's deterministic-source credit (its typed `source` is
    // prose on a round no tool ran, exactly like an own-leg tag).
    //
    // 日本語
    // 再主張は id だけでなく「内容」で結び付ける: エントリから読み戻したクレームのタイトルは、台帳がその id の下に記録した
    // タイトルと一致しなければならない — SKILL の「そのまま再主張する」約束がその一致を完全一致にする。id だけだと、
    // まったく新しいクレームが検証済み id の免除をまとえてしまう。台帳がタイトルを記録していないエントリは id の結び付けは
    // 保つが、下の検証下限の免除を失う — 呼び出し側に返すのは、移し替えの経路もそのようなエントリの決定的ソースの扱いを
    // 外さなければならないからである（その型付きの `source` は、ツールが走っていないラウンドでは散文にすぎない。自前の経路の
    // タグとまったく同じ）。
    const bindEntry = (
      claim: { id?: string; fixInduced: boolean; title: string },
      scanText?: string,
    ): boolean => {
      if (claim.fixInduced) {
        throw new Error(
          `stopReRule refused: ${claim.id ?? 'a body Critical'} carries ` +
            'the (fix-induced) marking — a stop re-rule posts only ' +
            're-assertions of verified findings, never new work under ' +
            'an old id.',
        );
      }
      const id = claim.id;
      if (id === undefined || !stopRulings.has(id)) {
        throw new Error(
          'stopReRule refused: a body Critical must carry exactly one ' +
            'still-stands ledger id — an entry no re-rule ruled standing ' +
            'posts a blocker no full round verified.',
        );
      }
      const ruling = stopRulings.get(id);
      if (ruling !== 'still-stands') {
        throw new Error(
          `stopReRule refused: ${id} is ruled ${ruling} yet a body ` +
            'Critical still carries its id — one ruling per finding.',
        );
      }
      const recorded = ledgerTitles.get(id);
      let unvouched = false;
      if (recorded === undefined) {
        unvouched = true;
        unvouchedReAssertions++;
        if (scanText !== undefined && DETERMINISTIC_TAG_RE.test(scanText)) {
          unvouchedTaggedReAssertions++;
        }
      } else if (recorded !== claim.title) {
        throw new Error(
          `stopReRule refused: ${id} is re-asserted with content that ` +
            'departs from the title the ledger recorded — a standing ' +
            'blocker re-asserts its verified claim, not a new claim ' +
            'under an old id.',
        );
      }
      carriedIds.add(id);
      return unvouched;
    };
    const ownCount = bodyCriticals.length - relocatedCriticals.length;
    for (const entry of bodyCriticals.slice(0, ownCount)) {
      bindEntry(
        readClaim(
          stripForUnattributedPost(entry).replace(LEADING_INVISIBLE_RE, ''),
        ),
        entry,
      );
    }
    for (const entry of relocatedEntries) {
      // The relocated leg binds the COLLAPSED title, symmetric with the
      // collapse the own leg's entries get at ingest: a multi-line title
      // whose first line matches the recorded claim must not smuggle new
      // claims in its tail past a first-line-only readback — the ledger
      // builder records only the first line, so no future round would ever
      // rule on the tail. The leading-invisible strip is the same symmetry.
      //
      // 日本語
      // 移し替えの経路は「潰した」タイトルで結び付ける。自前の経路のエントリが取り込み時に受ける潰しと対称: 1 行目が記録された
      // クレームと一致する複数行のタイトルが、1 行目だけの読み戻しを越えて末尾に新しいクレームを密輸してはならない — 台帳構築
      // 処理は 1 行目しか記録しないので、将来のどのラウンドも末尾について裁定しなくなる。先頭の不可視文字の除去も同じ対称性。
      const unvouched = bindEntry(
        readClaim(collapseEntry(entry.title).replace(LEADING_INVISIBLE_RE, '')),
      );
      // An unvouched relocated re-assertion loses its deterministic-source
      // credit: `relocatedDeterministic` counted it on the typed `source`
      // alone, and on a granted stop no tool ran that could make that
      // source provenance — without this the unverified softening below is
      // defeated by exactly the entries nobody's recorded title vouched.
      //
      // 日本語
      // 保証されていない移し替えの再主張は決定的ソースの扱いを失う: `relocatedDeterministic` は型付きの `source` だけで
      // それを数えたが、付与された停止ではそのソースを出所にできるツールは一つも走っていない — これが無いと、下の未検証の
      // 緩和は、まさに記録されたタイトルが保証しなかったエントリによって無効化されてしまう。
      if (unvouched && DETERMINISTIC_SOURCES.has(entry.source)) {
        unvouchedRelocatedDeterministic++;
      }
    }
    for (const id of stillStands) {
      if (!carriedIds.has(id)) {
        throw new Error(
          `stopReRule refused: ${id} is ruled still-stands but no body ` +
            'Critical carries its id — a standing blocker must post.',
        );
      }
    }
    if (bodyCriticals.length !== stillStands.size) {
      throw new Error(
        `stopReRule refused: ${bodyCriticals.length} body Criticals ` +
          `over ${stillStands.size} still-stands rulings — every ` +
          'still-stands ruling re-asserts exactly one body Critical.',
      );
    }
    // Interim hardening for the write-surface class (#10654): an
    // interactive (no-run-id) sidecar is CONSUMED once every bind above
    // passed — nothing else ever reads it (no parent is polling), and
    // left on disk it re-licences this same plan on a later, moved tree
    // (a replay clears a blocker no round re-verified). Consumed only
    // AFTER the full grant, so a refusal above leaves the sidecar for the
    // orchestrator's corrected retry. The gated sidecar stays: the parent
    // still reads it for completion, and its runId fence already refuses
    // replays across runs.
    //
    // 日本語
    // 書き込み面の問題類（#10654）への暫定的な強化: 対話的な（実行 ID の無い）サイドカーは、上のすべての結び付けを通った
    // 時点で「消費」する — 他に読むものは何も無く（ポーリングする親がいない）、ディスクに残すと、後で動いたツールの上で
    // この同じ計画を再許可してしまう（再生（replay）が、どのラウンドも再検証していないブロッカーを消す）。消費するのは付与
    // 全体の「後」だけなので、上で拒否された場合はオーケストレーターの修正版の再試行のためにサイドカーが残る。ゲート付きの
    // サイドカーは残す: 親が完了判定のためにまだそれを読み、その runId フェンスがすでに実行をまたいだ再生を拒否している。
    const grantRunId = (input.env ?? process.env)['QWEN_REVIEW_RUN_ID'];
    if (
      (typeof grantRunId !== 'string' || grantRunId === '') &&
      grantedStopTarget !== null
    ) {
      try {
        unlinkSync(tmpFile(grantedStopTarget, 'stop.json'));
      } catch {
        // already gone （すでに消えている）
      }
    }
  } else if (input.planPath) {
    // The gate ran above, where its claims were needed to dedup the model's
    // re-posts before provenance was taken. ONE invocation, reused here.
    //
    // 日本語
    // ゲートは上で実行済み。出所を取る前にモデルの再投稿を重複排除するためにそのクレームが必要だったからで、1 回の呼び出しをここで再利用する。
    bodyCriticals.push(...gate.criticals); // render + count toward `c`, deterministic （描画し `c` に数える。決定的）
    unreviewed.push(...gate.unreviewed);
    gateDisclosed.push(...gate.disclosed);
    // The blocker re-check accounting: an inventory item the round never
    // ruled on is unreviewed scope. Inert without the inventory side file;
    // a decided-stop round skips it with the other gates (its contract is
    // the ledger re-rule, disclosed as such).
    //
    // 日本語
    // ブロッカー再確認の帳簿: ラウンドが裁定しなかった一覧の項目は未レビューの範囲。一覧のサイドファイルが無ければ無効。
    // 決定済み停止のラウンドは他のゲートと一緒にこれを飛ばす（その約束は台帳の再裁定であり、そのように開示される）。
    unreviewed.push(
      ...blockerReCheckGate(input.planPath, input.blockerRulings).unreviewed,
    );
    testPlanNotes.push(...testPlanGate(input.planPath).notes);
    repositoryContextNotes.push(...repositoryContextGate(input.planPath));
    // Modeled-executable-system diffs (declared by the manifest domain) owe
    // per-layer reverse-audit coverage; an unwalked defect layer joins
    // `unreviewedDimensions` and caps a would-be Approve, exactly like a
    // dimension nobody reviewed. Inert on every diff the manifest does not mark.
    //
    // 日本語
    // モデル化された実行可能システムの差分（マニフェストのドメインで宣言）は、層ごとのリバース監査カバレッジを負う。
    // 巡回されていない欠陥層は `unreviewedDimensions` に加わり、誰もレビューしなかった観点とまったく同じく、Approve になる
    // はずのものに上限を課す。マニフェストが印を付けない差分ではすべて無効。
    unreviewed.push(...layerAuditGate(input.planPath, input.env).unreviewed);
  }
  // The non-convergence finding rides the SAME channel as the gates above,
  // and for the same reason: it is deterministic by provenance — this module
  // counted the streak from its own marker and side file, and the census
  // beside it is the orchestrator-supplied half, checked in `composeReview`
  // for shape and against everything this round reports before it could arm
  // the streak. There is no verifier for it and there never will be, so
  // routing it through `modelBodyCriticals` would demand one and cap the
  // verdict on a gap no repair can close. It is pushed AFTER that capture on
  // purpose; moving this line above it silently converts the finding into an
  // unsatisfiable cap.
  //
  // 日本語
  // 非収束の指摘は上のゲートと「同じ」経路に、同じ理由で乗る: 出所によって決定的だからである — このモジュールが自身の
  // マーカーとサイドファイルから streak を数え、横の集計はオーケストレーターが与えた半分で、streak を作動させる前に
  // `composeReview` で形と、このラウンドが報告するすべてに対して検査されている。これには検証者が無く今後も無いので、
  // `modelBodyCriticals` を通すとそれを要求し、どの修復でも閉じられない欠落で判定に上限を課してしまう。その取り込みの
  // 「後」に push するのは意図的; この行をその前に移すと、指摘が黙って満たせない上限に変わる。
  if (nonConvergence) bodyCriticals.push(nonConvergence);

  // The Criticals a verifier must have ruled on before this review may post them as
  // blockers. Only the MODEL's criticals are candidates — the gate's are excluded by
  // construction (they are not in `modelBodyCriticals`). Of the model's, `[build]`/
  // `[test]` (Agent 7 ran the tool) and `[probe]` (the verifier ran a probe) are
  // pre-confirmed and skip verification. `[lint]` is NOT trusted as a tag — a
  // model-written string containing it must not launder an unverified claim into a
  // blocker (that is what the gate's provenance-tracked criticals are for).
  // Relocated entries (the tail of `modelBodyCriticals` — pushed after the
  // input's own) are classified by the deferral channel's position-anchored
  // rule, counted in the split, not by the whole-entry tag scan the model's
  // own body Criticals get: they came in as deferral strings, and a
  // title-borne `[test]` must not exempt an unverified relocated claim from
  // the floor.
  //
  // 日本語
  // このレビューがブロッカーとして投稿する前に、検証者が裁定していなければならない Critical。候補はモデルの Critical だけ —
  // ゲートのものは構造上除外される（`modelBodyCriticals` に含まれない）。モデルのもののうち、`[build]`/`[test]`（Agent 7 が
  // ツールを実行した）と `[probe]`（検証者がプローブを実行した）は事前確認済みで検証を飛ばす。`[lint]` はタグとして信頼
  // 「しない」 — それを含むモデルが書いた文字列が、未検証のクレームをブロッカーに洗浄してはならない（それこそゲートの
  // 出所を追跡した Critical の役目である）。
  // 移し替えたエントリ（`modelBodyCriticals` の末尾 — 入力自身のものの後に push される）は、モデル自身の本文 Critical が
  // 受けるエントリ全体のタグ走査ではなく、振り分けで数えた先送り経路の位置アンカー付き規則で分類する: それらは先送りの
  // 文字列として入ってきたもので、タイトル中の `[test]` が未検証の移し替えクレームを下限から免除してはならない。
  const relocatedCount = relocatedCriticals.length;
  const ownBodyCriticals = modelBodyCriticals.slice(
    0,
    modelBodyCriticals.length - relocatedCount,
  );
  const nonDeterministicBodyCriticals =
    ownBodyCriticals.filter((x) => !DETERMINISTIC_TAG_RE.test(x)).length +
    (relocatedCount - relocatedDeterministic) +
    // On a granted stop no tool ran this round, so an UNVOUCHED
    // re-assertion's `[build]`/`[test]`/`[probe]` substring is prose, not
    // provenance, and may not feed the deterministic exception the
    // softening reads. Vouched re-assertions keep theirs — they re-assert
    // findings a full round verified, tag and all — and the CLI-minted
    // nonConvergence Critical is deterministic by provenance and never
    // rides this term. The relocated term is the same correction on the
    // other leg: an unvouched relocated entry was counted into
    // `relocatedDeterministic` on its typed `source` alone, and adding it
    // back here keeps its blocker unverified-softenable like its own-leg
    // twin.
    //
    // 日本語
    // 付与された停止ではこのラウンドでツールは一つも走っていないので、「保証されていない」再主張の `[build]`/`[test]`/`[probe]`
    // という部分文字列は出所ではなく散文であり、緩和が読む決定的の例外に入れてはならない。保証された再主張はそれを保つ —
    // フルラウンドが検証した指摘を、タグも含めて再主張しているから — し、CLI が発行する nonConvergence の Critical は出所に
    // よって決定的で、この項には決して乗らない。移し替えの項はもう片方の経路での同じ補正: 保証されていない移し替え
    // エントリは型付きの `source` だけで `relocatedDeterministic` に数えられたので、ここで足し戻すと、そのブロッカーは自前の
    // 経路の双子と同様に未検証として緩和可能なままになる。
    (stopReRuleGranted
      ? unvouchedTaggedReAssertions + unvouchedRelocatedDeterministic
      : 0);
  const criticalsNeedingVerify = stopReRuleGranted
    ? // Every posted blocker on a granted stop re-rule is a re-assertion,
      // under its original id, of a finding a previous full round verified —
      // and the completeness gate above already proved the set exact. But
      // the exemption belongs to the entries the ledger's recorded title
      // vouched for: a re-assertion nobody recorded content for cannot be
      // SHOWN to be one, and rides the regular floor instead. No verifier
      // ran this round because no agents did.
      //
      // 日本語
      // 付与された停止の再裁定で投稿されるブロッカーはすべて、前のフルラウンドが検証した指摘の、元の id での再主張 — そして
      // 上の完全性ゲートがすでにその集合が正確であることを証明した。だが免除は、台帳の記録されたタイトルが保証したエントリの
      // ものである: 誰も内容を記録していない再主張は、そうだと「示す」ことができず、代わりに通常の下限に乗る。エージェントが
      // 走っていないので、このラウンドでは検証者も走っていない。
      unvouchedReAssertions
    : criticalsInline + nonDeterministicBodyCriticals;
  // Fail closed at every exit: this flag softens a Request changes below, and
  // it must end up true whenever the review posts non-deterministic Criticals
  // and CANNOT SHOW they were verified — verifier absent, transcripts
  // unreadable, or no plan to check against. "Could not show" and "was not"
  // read the same to the person the blocker would be posted at.
  //
  // 日本語
  // すべての出口でフェイルクローズ: このフラグは下で Request changes を緩和するもので、レビューが決定的でない Critical を
  // 投稿し、それが検証されたことを「示せない」とき — 検証者が無い、トランスクリプトが読めない、照合する計画が無い — は
  // 常に true にならなければならない。「示せなかった」と「そうではなかった」は、ブロッカーが投稿される相手には同じに読める。
  let criticalsUnverified = false;

  // Coverage is NOT taken from the input. It is recomputed here, from the
  // harness's own per-agent transcripts.
  //
  // The previous shape accepted a `coverage` object inside this very JSON — a
  // document the model writes. Hardening `check-coverage` while this still
  // believed a hand-typed `{"ok": true}` would have moved the forgery one hop
  // downstream and made it *cheaper*: one object, instead of the eighteen
  // fabricated receipts it actually wrote the last time it wanted an approval.
  // A caller cannot forge what it cannot supply, so it no longer supplies this.
  //
  // What it supplies is `planPath` — a path, whose contents the CLI wrote. The
  // transcripts are found from the environment the CLI exported.
  //
  // 日本語
  // カバレッジは入力から取ら「ない」。ここで、ハーネス自身のエージェントごとのトランスクリプトから再計算する。
  //
  // 以前の形は、まさにこの JSON — モデルが書く文書 — の中の `coverage` オブジェクトを受け入れていた。これが手書きの
  // `{"ok": true}` を信じたまま `check-coverage` を強化しても、偽造を 1 段下流へ移し、しかも「安く」するだけだった:
  // 前回承認が欲しかったときに実際に書いた 18 個の捏造された受領記録の代わりに、オブジェクト 1 つで済む。呼び出し側は
  // 渡せないものは偽造できないので、もうこれは渡させない。
  //
  // 渡すのは `planPath` — CLI が中身を書いたファイルのパス。トランスクリプトは CLI がエクスポートした環境から見つける。
  if (stopReRuleGranted) {
    // Nothing to recompute: no agents, no transcripts, no receipts. The
    // grant's two-read gate (the plan's own nothingToReview plus the
    // runId-fenced sidecar) is what stands where coverage proof would.
    // The verify floor still reads the exemption: a re-assertion the
    // recorded title could not vouch for leaves its Critical unverified.
    //
    // 日本語
    // 再計算するものは無い: エージェントも、トランスクリプトも、受領記録も無い。カバレッジの証明の代わりに立つのは、付与の
    // 2 回読みのゲート（計画自身の nothingToReview と、runId で守られたサイドカー）である。検証下限は引き続き免除を読む:
    // 記録されたタイトルが保証できなかった再主張は、その Critical を未検証のままにする。
    criticalsUnverified = criticalsNeedingVerify >= 1;
  } else if (!input.planPath) {
    coverageEntries.push({
      subject: 'coverage',
      reason:
        'no plan was given, so this run cannot show that any of the diff ' +
        'was read',
      subjectZh: '覆盖情况',
      reasonZh: '未提供 plan，本次运行无法证明 diff 的任何部分被读过',
    });
    criticalsUnverified = criticalsNeedingVerify >= 1;
  } else {
    try {
      const cov = coverageFromTranscripts(input.planPath, input.env);
      plannedChunks = cov.plannedChunks;
      coveredChunks = cov.coveredChunks;
      // Operator register only, and NOT pushed through `coverageEntries`: that
      // channel caps (every entry folds into the unreviewed-dimension cap and
      // the posted "Not reviewed:" list), and a check this new must not be
      // able to take an Approve away before anyone has seen how often it
      // fires.
      //
      // A NOTE, not a FIX. A `FIX:` line is a repair the skill tells the
      // orchestrator to perform this round, and re-capturing or re-planning
      // must NOT be performed mid-round: the plan's mtime is the epoch the
      // round's prompt records and transcripts are fenced on. So it rides the
      // channel for repairs that are named and withheld. What is withheld is
      // exactly that — the suffix does not forbid repairing an unreadable
      // path, which moves no plan.
      //
      // 日本語
      // 運用者向けの語り口のみで、`coverageEntries` には push「しない」: その経路は上限を課す（すべてのエントリが
      // unreviewed-dimension の上限と投稿される「Not reviewed:」一覧に畳み込まれる）ので、ここまで新しい検査が、どれくらいの
      // 頻度で発火するか誰も見ないうちに Approve を奪えてはならない。
      //
      // FIX ではなく NOTE。`FIX:` 行はスキルがオーケストレーターにこのラウンドで実行させる修復であり、再キャプチャや再計画は
      // ラウンドの途中で実行しては「ならない」: 計画の mtime は、ラウンドのプロンプト記録とトランスクリプトが固定されている
      // エポックだからである。だから、名指しはするが保留する修復の経路に乗せる。保留されるのはまさにそれ — 接尾辞は、計画を
      // 動かさない読めないパスの修復までは禁じていない。
      if (cov.selectionDrift !== null) {
        waivedFixes.push(
          // Names the artifact, not a direction: this command prints no
          // coverage summary, so "the coverage below" pointed at the VOLUME
          // and CONVERGENCE lines that follow it.
          //
          // 日本語
          // 方向ではなく成果物を名指す: このコマンドはカバレッジの要約を出力しないので、「下のカバレッジ」はその後に続く VOLUME
          // と CONVERGENCE の行を指してしまっていた。
          `selection drift: ${cov.selectionDrift}. The coverage this round ` +
            `reports is against the plan as written; do not re-capture or ` +
            `re-plan mid-round.`,
        );
      }
      for (const id of cov.missingChunks) missingReceipts.push(id);
      unplannedDeclared.push(...cov.unplannedDeclarations);
      for (const id of cov.uncoverableChunks) {
        // The caller may already have named this chunk, but in a richer form:
        // `chunk 5 (src/big.min.js)` vs the bare `chunk 5` here. A strict-equality
        // dedup misses that and the body reads "Not reviewed: chunk 5, chunk 5".
        // Compare by the `chunk <id>` prefix.
        //
        // 日本語
        // 呼び出し側がすでにこのチャンクを、より詳しい形で名指しているかもしれない: ここでの裸の `chunk 5` に対して
        // `chunk 5 (src/big.min.js)`。厳密な等価比較による重複排除はそれを見逃し、本文が「Not reviewed: chunk 5, chunk 5」と
        // 読めてしまう。`chunk <id>` の接頭辞で比較する。
        const prefix = `chunk ${id}`;
        const already = uncoverable.some(
          (e) => e === prefix || e.startsWith(`${prefix} `),
        );
        if (!already) uncoverable.push(prefix);
      }
      for (const label of cov.idleAgents) {
        coverageEntries.push({
          subject: label,
          publicSubject: publicAgentSubject(label),
          reason: 'the agent made no tool call: it read nothing',
          reasonZh: '该 agent 未发起任何工具调用：它什么都没读',
        });
      }
      if (cov.idleAgents.length > 0) {
        remediation.push(
          'idle agents: relaunch each with the same printed prompt — it already ' +
            'names the brief and the diff reads; an agent that makes no tool ' +
            'call has reviewed nothing, whatever its return says',
        );
      }
      // The defect that actually happened, named as itself. A blind agent was
      // launched with a prompt that never mentioned the diff, so it could not
      // have read it — and relaunching it would produce another agent that
      // cannot either. Do not call this a whiff; the prompt is the bug.
      // The rebuild command goes to stderr with the other remediation, not into
      // this line: the line lands in the posted body, and `qwen review
      // agent-prompt` is not something a PR author can run.
      //
      // 日本語
      // 実際に起きた欠陥を、そのものとして名指す。盲目の（blind）エージェントは差分に一度も触れないプロンプトで起動されたので、
      // それを読めたはずがない — そして再起動しても、やはり読めないエージェントがもう一つできるだけ。これを「空振り（whiff）」と
      // 呼ばないこと。プロンプトがバグなのである。
      // 再構築コマンドは、この行ではなく他の修復方法と一緒に stderr へ出す: この行は投稿本文に入り、`qwen review agent-prompt` は
      // PR 作者が実行できるものではないからである。
      for (const label of cov.blindAgents) {
        coverageEntries.push({
          subject: label,
          publicSubject: publicAgentSubject(label),
          reason:
            'launched with a prompt that never named the diff file, so it ' +
            'could not have read it',
          reasonZh: '启动 prompt 从未提到 diff 文件，它不可能读过 diff',
        });
      }
      if (cov.blindAgents.length > 0) {
        remediation.push(
          'blind agents: rebuild each prompt with `"${QWEN_CODE_CLI:-qwen}" ' +
            `review agent-prompt --plan ${planRef} --chunk <id>\` (or \`--role <r>\`) ` +
            '`[--rules <rules file>]` and launch an agent with it verbatim — ' +
            'do not relaunch the old prompt; a second blind agent reads no ' +
            'more than the first',
        );
      }
      // Worked, but not on the diff. Not idle and not blind — it had the path and
      // spent its run somewhere else, which on a diff with deletions means it
      // reviewed a file the removed lines are simply not in.
      //
      // 日本語
      // 作業はしたが差分に対してではない。何もしなかった（idle）わけでも盲目（blind）でもない — パスは持っていたが実行を別の場所に
      // 費やした。削除を含む差分では、それは削除された行がそもそも存在しないファイルをレビューしたことを意味する。
      for (const label of cov.unopenedAgents) {
        coverageEntries.push({
          subject: label,
          publicSubject: publicAgentSubject(label),
          reason:
            'pointed at diff lines it never opened: it made tool calls, but ' +
            'none of them read the diff',
          reasonZh:
            '启动 prompt 为它指定了 diff 中的行，但它从未打开：有工具调用，' +
            '却没有一次读取 diff',
        });
      }
      if (cov.unopenedAgents.length > 0) {
        remediation.push(
          'agents that never opened the diff: relaunch each with the same ' +
            'printed prompt — the prompt already names the diff and its ranges; ' +
            'the read is what proves the review happened',
        );
      }
      budgetGapNotes.push(...cov.budgetGaps);
      recoveredFromPriorAttempt = cov.recoveredAgents;
      // The prompt was built in code and edited on the way to the agent. This caps
      // for the same reason the others do: what the agent was actually asked is not
      // what this skill's guarantees are written against.
      // `coverage.ts` already writes these self-explanatory (`… — launched with a
      // prompt that is not the one the CLI built`), so push the label as-is —
      // wrapping it in a second ` — ` clause read as one run-on sentence with two
      // dashes. Same for `missingRoles` below; `unreadBriefs` already did this.
      // rewritten, missing-role and unread-brief entries arrive structurally
      // (`cov.disclosures`, push order preserved) — their labels can carry
      // em-dashes of their own, which is why they are never reparsed here.
      //
      // 日本語
      // プロンプトはコードで構築され、エージェントへ渡る途中で編集された。これも他と同じ理由で上限を課す: エージェントが実際に
      // 何を頼まれたかが、このスキルの保証が前提としているものと違うからである。
      // `coverage.ts` はすでにこれらを説明付きで書く（`… — launched with a prompt that is not the one the CLI built`）ので、
      // ラベルをそのまま push する — 2 つ目の ` — ` 節で包むと、ダッシュが 2 つある 1 つの長い文に読めてしまった。下の
      // `missingRoles` も同様。`unreadBriefs` はすでにそうしていた。
      // 書き換え・役割の欠落・ブリーフ未読のエントリは構造化された形で届く（`cov.disclosures`、push の順序を保持） — その
      // ラベルは自前の em ダッシュを持ちうるので、ここで再解析することは決してない。
      coverageEntries.push(...cov.disclosures);
      if (cov.rewrittenPrompts.length > 0) {
        remediation.push(
          'rewritten launches: re-run `"${QWEN_CODE_CLI:-qwen}" review ' +
            `agent-prompt --plan ${planRef} --chunk <id>\` (or \`--role <r>\`, with ` +
            '`--file <path>` for an invariant agent) `[--rules <rules file>]` ' +
            'for each named agent and pass its output unedited — copy it, do ' +
            'not retype it. Pass --rules whenever the review loaded any, or ' +
            'the rebuilt brief silently drops the project rules',
        );
      }
      // A dimension nobody reviewed. This is exactly what `unreviewedDimensions`
      // has always meant, arrived at from the plan instead of from the orchestrator
      // noticing — which, on the run that never launched Agent 0, it did not.
      //
      // 日本語
      // 誰もレビューしなかった観点。これは `unreviewedDimensions` が常に意味してきたことそのものだが、オーケストレーターが
      // 気付くことからではなく計画から到達したもの — Agent 0 を一度も起動しなかった実行では、オーケストレーターは気付かなかった。

      if (cov.missingRoles.length > 0) {
        remediation.push(
          'missing briefs: build every required prompt in one call — ' +
            `\`"\${QWEN_CODE_CLI:-qwen}" review agent-prompt --plan ${planRef} ` +
            '--roster [--rules <rules file>]` — and launch one agent per block ' +
            'it prints, verbatim; `--role <n>` or `--chunk <id>` rebuilds a ' +
            'single one. Pass --rules whenever the review loaded any',
        );
      }
      // Launched, but never read the brief it was pointed at: it reviewed with no
      // dimension, no severity definitions and no project rules.
      //
      // 日本語
      // 起動はしたが、指示されたブリーフを一度も読まなかった: 観点も、重大度の定義も、プロジェクトの規則も無しにレビューした。

      if (cov.unreadBriefs.length > 0) {
        remediation.push(
          'unread briefs: relaunch each agent with the same printed prompt — ' +
            'the agent must OPEN the brief file the prompt names; that read ' +
            'is the receipt',
        );
      }
    } catch (err) {
      // Two different failures, and they must not wear each other's message. A
      // malformed plan is the caller's mistake and says so; missing transcripts
      // are an environment fault (a read-only HOME, a sandbox) and say *that*.
      // Both cap — a run that cannot show what it read has not shown it read
      // anything — but a reader chasing "could not read the transcripts" over a
      // plan with no `chunks[]` is chasing the wrong thing.
      //
      // A third, for the same reason: outcomes that do not partition the plan
      // are a defect in the coverage walk, and "the plan could not be used"
      // would send the operator to re-capture a diff that was never the
      // problem.
      //
      // 日本語
      // 2 つの異なる失敗であり、互いのメッセージをまとってはならない。不正な計画は呼び出し側の誤りでそう言い、トランス
      // クリプトが無いのは環境の不具合（読み取り専用の HOME、サンドボックス）で「そう」言う。どちらも上限を課す — 何を読んだか
      // 示せない実行は、何かを読んだことを示していない — が、`chunks[]` の無い計画に対して「トランスクリプトを読めなかった」を
      // 追いかける読み手は、見当違いのものを追っている。
      //
      // 3 つ目も同じ理由で: 計画を分割しない結果はカバレッジ巡回の欠陥であり、「計画を使えなかった」と言うと、運用者を、
      // 一度も問題ではなかった差分の再キャプチャへ向かわせてしまう。
      const why =
        err instanceof TranscriptsUnavailableError
          ? `could not read the agents' transcripts (${err.message})`
          : err instanceof ChunkPartitionError
            ? `the coverage check contradicted its own plan (${err.message})`
            : `the plan could not be used (${(err as Error).message})`;
      const whyZh =
        err instanceof TranscriptsUnavailableError
          ? `无法读取 agent 的运行记录（${err.message}）`
          : err instanceof ChunkPartitionError
            ? `覆盖率检查与其自身的 plan 相矛盾（${err.message}）`
            : `plan 无法使用（${(err as Error).message}）`;
      coverageEntries.push({
        subject: 'coverage',
        reason: `${why}, so this run cannot show that any of the diff was read`,
        subjectZh: '覆盖情况',
        reasonZh: `${whyZh}，本次运行无法证明 diff 的任何部分被读过`,
      });
    }

    // Step 4 (verify) and Step 5 (reverse audit) ran, and read their briefs?
    // `check-coverage` proves Step 3, but it runs at Step 3D — before these exist —
    // and their count is not in the plan, so its roster cannot reach them. This is
    // the floor that does, and only `compose-review` asks it, which runs at high
    // and medium effort. Reverse audit is required only at high; medium skips it by
    // design, and `verificationGaps` caps a clean medium verdict at Comment instead
    // of flagging it as missing. Verify runs at both, once the review
    // has non-deterministic findings to verify. Deterministic `[build]`/`[test]`
    // findings are pre-confirmed and skip verification by design, so they do not
    // demand a verifier — including a body Critical that carries their source tag.
    // Its own try, so a read failure here says so rather than wearing the coverage
    // message, and does not undo a coverage pass a line above it.
    //
    // 日本語
    // Step 4（検証）と Step 5（リバース監査）は実行され、ブリーフを読んだか？ `check-coverage` は Step 3 を証明するが、
    // それは Step 3D — これらが存在する前 — に走り、それらの数は計画に無いので、そのロスターはそれらに届かない。届くのは
    // この下限であり、それを問うのは high と medium の effort で走る `compose-review` だけ。リバース監査が必須なのは high
    // だけで、medium は設計上それを飛ばし、`verificationGaps` は欠落として扱う代わりにクリーンな medium の判定を Comment に
    // 抑える。検証は、レビューに検証すべき決定的でない指摘があれば両方で走る。決定的な `[build]`/`[test]` の指摘は事前確認済みで
    // 設計上検証を飛ばすので、検証者を要求しない — それらのソースタグを持つ本文 Critical も含めて。
    // 独自の try にしているので、ここでの読み取り失敗はカバレッジのメッセージをまとわずにそう言い、1 行上のカバレッジの合格を
    // 取り消さない。
    try {
      // Deferred findings count toward the delivery floor: they publish in
      // the body as the deferral list, and an unverified claim published as
      // "recorded, not requested" is still an unverified claim published — a
      // deferrals-only APPROVE must not slip past the verifier floor that a
      // posting run would have met. NON-DETERMINISTIC deferrals only, the
      // same exclusion the body Criticals get: a `[build]`/`[test]`/`[probe]`
      // finding is pre-confirmed and Step 4 launches no verifier for it, so
      // counting it demands a delivery that cannot exist — the cap never
      // lifts, the anchor is withheld every round, and the full-range
      // re-review loop the posture exists to end is regenerated by its own
      // enforcement. (Deferral entries carry their source tag for exactly
      // this scan — the SKILL's entry format.)
      //
      // 日本語
      // 先送りした指摘も成果物の下限に数える: それらは先送り一覧として本文に公開され、「記録済み、要求なし」として公開された
      // 未検証のクレームも、公開された未検証のクレームに変わりはない — 先送りだけの APPROVE が、投稿する実行なら満たして
      // いたはずの検証者の下限をすり抜けてはならない。数えるのは決定的でない先送りだけで、本文 Critical と同じ除外:
      // `[build]`/`[test]`/`[probe]` の指摘は事前確認済みで Step 4 は検証者を起動しないので、それを数えると存在しえない成果物を
      // 要求することになる — 上限は決して外れず、アンカーは毎ラウンド保留され、姿勢が終わらせるために存在する範囲全体の
      // 再レビューのループが、その強制自体によって再発生する。（先送りエントリがソースタグを持つのは、まさにこの走査のため —
      // SKILL のエントリ形式。）
      const findingsToVerify =
        criticalsInline +
        suggestionsInline +
        nonDeterministicBodyCriticals +
        deferredSuggestions.filter((e) => !DETERMINISTIC_SOURCES.has(e.source))
          .length;
      const verification = verificationGaps(
        input.planPath,
        { postsFindings: findingsToVerify > 0 },
        input.env,
      );
      // Structural, both languages — no boundary is recovered from rendered
      // prose (reparsing was the bug the disclosure entries already fixed).
      //
      // 日本語
      // 構造化された形で両言語 — 描画済みの散文から境界を復元することはしない（再解析こそ、開示エントリがすでに直したバグだった）。
      for (const gap of verification.gaps) {
        coverageEntries.push({
          subject: gap.subject,
          reason: gap.reason,
          subjectZh: gap.subjectZh,
          reasonZh: gap.reasonZh,
        });
      }
      remediation.push(...verification.remediation);
      waivedFixes.push(...verification.waived);
      criticalsUnverified =
        verification.unverifiedFindings && criticalsNeedingVerify >= 1;
    } catch (err) {
      coverageEntries.push({
        subject: 'verification',
        reason:
          `could not check that Step 4 and Step 5 ran ` +
          `(${(err as Error).message})`,
        subjectZh: '验证',
        reasonZh: `无法检查步骤 4 与步骤 5 是否运行（${(err as Error).message}）`,
      });
      // Fail closed: a verification that cannot be CHECKED is not a
      // verification that happened.
      //
      // 日本語
      // フェイルクローズ: 「確認できない」検証は、行われた検証ではない。
      criticalsUnverified = criticalsNeedingVerify >= 1;
    }
  }

  // The pipelined loop's invariant, machine-checked. "The last round's
  // verification completes before Step 6" used to be STRUCTURAL — the serial
  // loop could not build round k+1 before round k's verdicts merged — and
  // pipelining replaced the structure with a tag the orchestrator adds,
  // removes, and reads by hand. The delivery floor above cannot see the miss:
  // it asks for ONE clean verify delivery across the whole key family, and
  // each round's verifier is keyed by that round's findings digest, so round
  // 1's launch clears the floor while round 5's findings go out unverified.
  // So the findings file itself is read here: a surviving tag is an entry no
  // verifier ruled on, and it caps the verdict whether or not Step 6's read
  // excluded it. The path is a caller-written input like `planPath`; the
  // check fails CLOSED when it does not read, and fails OPEN when it is
  // omitted — a medium review runs no Step 5 and has no findings file.
  //
  // 日本語
  // パイプライン化したループの不変条件を機械的に検査する。「最後のラウンドの検証は Step 6 の前に完了する」は以前は
  // 「構造的」だった — 直列のループは、ラウンド k の判定がマージされる前にラウンド k+1 を構築できなかった — が、
  // パイプライン化がその構造を、オーケストレーターが手で付け外しし読むタグに置き換えた。上の成果物の下限はこの見落としを
  // 見られない: それはキーの系統全体でクリーンな検証の成果物を「1 つ」要求し、各ラウンドの検証者はそのラウンドの指摘の
  // ダイジェストをキーにするので、ラウンド 1 の起動で下限は満たされる一方、ラウンド 5 の指摘は未検証のまま出ていってしまう。
  // だからここで指摘ファイル自体を読む: 残ったタグはどの検証者も裁定しなかったエントリであり、Step 6 の読み取りがそれを
  // 除外したかどうかにかかわらず判定に上限を課す。パスは `planPath` と同様に呼び出し側が書く入力。読めなければフェイル
  // クローズし、省略されればフェイルオープンする — medium のレビューは Step 5 を実行せず、指摘ファイルを持たない。
  let findingsUnverifiedAtCompose = false;
  let findingsFileUnreadable = false;
  let unverifiedTagCount = 0;
  const findingsPath: unknown = input.findingsPath;
  if (findingsPath !== undefined && findingsPath !== null) {
    if (typeof findingsPath !== 'string' || findingsPath.trim() === '') {
      throw new TypeError(
        `compose-review: findingsPath must be a non-empty string, got ${JSON.stringify(findingsPath)}`,
      );
    }
    try {
      const findingsContent = readFileSync(findingsPath, 'utf8');
      unverifiedTagCount = (
        findingsContent.match(UNVERIFIED_FINDING_TAG_RE) ?? []
      ).length;
      findingsUnverifiedAtCompose = unverifiedTagCount > 0;
      if (findingsUnverifiedAtCompose) {
        // The relaunch is a `--role verify` build, which the compose floor
        // gates: a FIX the verify builder would refuse (exit 4) is withheld
        // and explained, like the coverage check's own (`waived`), or the
        // one repair round Step 6 prescribes is spent on a refusal and the
        // same FIX comes back. Same predicate as `verifyBudgetExhausted`
        // in the coverage check, asked here for this FIX.
        //
        // 日本語
        // 再起動は `--role verify` の構築で、compose の下限がそれを条件付けする: 検証の構築処理が拒否する（exit 4）FIX は、
        // カバレッジチェック自身のもの（`waived`）と同様に保留して説明する。さもないと Step 6 が規定する唯一の修復ラウンドが
        // 拒否に費やされ、同じ FIX が戻ってくる。カバレッジチェックの `verifyBudgetExhausted` と同じ述語を、この FIX のために
        // ここで問う。
        const floorRefusal = verifyBudgetExhausted(
          input.env ?? process.env,
          Date.now(),
          input.planPath,
        );
        if (floorRefusal === null) {
          remediation.push(
            'findings still tagged `— [unverified]`: relaunch the verifier ' +
              'for each tagged entry (Step 4, `--role verify` with that ' +
              'entry), apply its verdict in the cumulative findings file, ' +
              'and run compose-review again with the updated file',
          );
        } else {
          waivedFixes.push(
            'findings still tagged `— [unverified]`: the relaunch FIX is ' +
              "withheld — the plan's wall is at or under the compose floor (" +
              `${wallLeftText(floorRefusal.remainingSeconds)}, floor ` +
              `${minutesPhrase(floorRefusal.composeFloorSeconds)}), so the ` +
              'verify builder would refuse each relaunch (exit 4); the tags ' +
              'stand and cap the verdict, so do not attempt it',
          );
        }
      }
    } catch {
      findingsFileUnreadable = true;
      findingsUnverifiedAtCompose = true;
      remediation.push(
        'findings file not readable: pass the cumulative reverse-audit ' +
          "findings file — the one every round's `--findings` received — " +
          'as `findingsPath` in the state JSON, and run compose-review ' +
          'again',
      );
    }
  }

  const contextUnavailable = toBool(
    input.contextUnavailable,
    'contextUnavailable',
  );

  // The plan's posture record, read BEFORE the licence below (#10104): the
  // same fact the floor arm in `composeReview` acted on. Where it is
  // present the round's shape was already spent on the critical resolution,
  // so its deferrals are licensed even in the two states the doubt arms
  // below name — the licence may not flag the very deferral the floor arm
  // enforced. The disclosure further down reads this same const.
  //
  // 日本語
  // 計画の姿勢記録を下の許可より「前」に読む（#10104）: `composeReview` の下限の分岐が基づいて動いたのと同じ事実。それが
  // 存在すれば、ラウンドの形はすでに critical の解決に費やされているので、下の疑いの分岐が名指す 2 つの状態でも、その
  // 先送りは許可される — 許可が、下限の分岐が強制したまさにその先送りに印を付けてはならない。さらに下の開示も同じ定数を読む。
  const fixAudit = fixAuditShapeFacts(input.planPath);

  // The deferral licence, decided here because two of its arms need inputs
  // parsed above: deferring is only ever licensed by the posture —
  // `critical` at any round; `auto` from round 2 (the code-age rule) and
  // round 6 (the floor); `auto` beside the plan's own fix-audit record
  // (#10104), whatever the round or the context state; never an explicit
  // `suggestion` (posture off), never round 1 of `auto` WITHOUT the plan
  // record (no posture, no age reference), never `auto` in the
  // context-unavailable state WITHOUT the plan record (the round is
  // unknowable — SKILL resolves it as round 1), and never with the field
  // ABSENT beside a non-empty list when the plan carries no fix-audit
  // record (the licence cannot be checked, and the channel ships in the
  // same PR as the field — omission is fail-closed, not grandfathered).
  // A present plan record IS the licence in that state: the round's shape
  // was spent on the critical resolution, and the deferral is what the
  // floor arm enforced. The response
  // is a CAP, not a refusal: a thrown compose loses the whole round,
  // Criticals included, and `prevRound` is a best-effort side-file read
  // whose every failure mode returns 0 — a missing file at a true round 6
  // must degrade to a disclosed, uncertified verdict, never to no verdict
  // at all. The findings render; the cap keeps anything from certifying
  // past them; the anchor is withheld with every other cap.
  //
  // 日本語
  // 先送りの許可を、2 つの分岐が上でパースした入力を必要とするのでここで決める: 先送りを許可するのは常に姿勢だけ —
  // 任意のラウンドの `critical`、ラウンド 2 から（コード年齢規則）とラウンド 6 から（下限）の `auto`、ラウンドやコンテキストの
  // 状態にかかわらず計画自身の fix-audit 記録を伴う `auto`（#10104）。明示的な `suggestion`（姿勢オフ）、計画記録の「無い」
  // `auto` のラウンド 1（姿勢も年齢の基準も無い）、計画記録の「無い」context-unavailable 状態の `auto`（ラウンドが分からない —
  // SKILL はラウンド 1 として解決する）、そして計画が fix-audit 記録を持たないのに空でない一覧の横でフィールドが「無い」場合
  // （許可を検査できず、経路はフィールドと同じ PR で出荷された — 省略はフェイルクローズで、既得権扱いはしない）は決して
  // 許可しない。計画記録が存在すれば、その状態ではそれが許可である: ラウンドの形は critical の解決に費やされ、先送りは
  // 下限の分岐が強制したものだからである。対応は拒否ではなく「上限」: 例外を投げる compose は Critical も含めラウンド全体を
  // 失い、`prevRound` はベストエフォートのサイドファイル読み取りで、その失敗モードはすべて 0 を返す — 本当のラウンド 6 で
  // ファイルが無い場合は、判定なしではなく、開示された認証なしの判定に劣化しなければならない。指摘は描画され、上限が
  // それらを越えて何かを認証することを防ぎ、アンカーは他のすべての上限と同様に保留される。
  const unlicensedDeferral =
    deferredSuggestions.length === 0
      ? null
      : floorAbsent && fixAudit === null
        ? 'the state carried no recognisable `severityFloor`, so the licence cannot be checked'
        : severityFloor === 'suggestion'
          ? 'the operator turned the posture off (`--severity-floor suggestion`)'
          : severityFloor === 'auto' && contextUnavailable && fixAudit === null
            ? 'the round is unknowable in the context-unavailable state'
            : severityFloor === 'auto' && prevRound === 0 && fixAudit === null
              ? 'no posture is engaged on round 1 and no age reference exists'
              : null;
  const presubmitRaw: unknown = input.presubmit ?? {};
  if (typeof presubmitRaw !== 'object' || Array.isArray(presubmitRaw)) {
    throw new TypeError(
      `compose-review: presubmit must be an object, got ${JSON.stringify(presubmitRaw)}`,
    );
  }
  const presubmitObj = presubmitRaw as Record<string, unknown>;
  const downgradeApprove = toBool(
    presubmitObj['downgradeApprove'],
    'presubmit.downgradeApprove',
  );
  const downgradeRequestChanges = toBool(
    presubmitObj['downgradeRequestChanges'],
    'presubmit.downgradeRequestChanges',
  );
  // Display prose the model wrote, quoted like every other model-written
  // line the body carries (`quotedProse`: comment grammar, marker lines
  // and footer spans go inert — a `<!--` in a reason swallowed the rest
  // of the body, a forged footer posted as attribution), then capped: a
  // reason is a sentence, and one sixty thousand characters long pushed
  // the body onto the truncation rung by itself (#9940 review, audit 3
  // and 4). Cut by code point, with the cut disclosed.
  // The LIST is capped as well as each entry: three hundred capped reasons
  // pushed the body onto the truncation rung as surely as one long one
  // (#9940 review, audit 5). Raw HTML openers go inert (`&lt;`): a cut
  // that lands inside `<details>…</details>` leaves the element open over
  // the rest of the body.
  //
  // 日本語
  // モデルが書いた表示用の散文で、本文が運ぶ他のすべてのモデルが書いた行と同様に引用処理する（`quotedProse`: コメント構文・
  // マーカー行・フッター範囲を無効化する — 理由中の `<!--` が本文の残りを飲み込み、偽造フッターが帰属として投稿された）。
  // その後に上限で切る: 理由は 1 文であり、6 万文字の理由 1 つで本文が単独で切断の段に押し出された（#9940 のレビュー、
  // 監査 3 と 4）。コードポイント単位で切り、切ったことを開示する。
  // 各エントリだけでなく「一覧」も上限で抑える: 上限で切った理由 300 個は、長い 1 つと同じく確実に本文を切断の段に押し出した
  // （#9940 のレビュー、監査 5）。生の HTML の開始は無効化する（`&lt;`）: `<details>…</details>` の中に落ちた切れ目は、
  // 要素を本文の残り全体の上で開いたままにするからである。
  const cappedReasons = toStringList(
    presubmitObj['downgradeReasons'],
    'presubmit.downgradeReasons',
  ).map((raw) => {
    // One line of prose, like `by`: a line break in a reason put a fence
    // or a `<!DOCTYPE` at a line start, and the block it opened ran over
    // the footer and the ledger marker (#9940 review, audit 6).
    //
    // 日本語
    // `by` と同様に 1 行の散文: 理由中の改行は行頭にフェンスや `<!DOCTYPE` を置き、それが開いたブロックがフッターと台帳
    // マーカーを越えて続いた（#9940 のレビュー、監査 6）。
    const reason = quotedProse(raw.replace(/\s+/g, ' ').trim(), attribution);
    const points = [...reason];
    // The per-reason cap bounds the MODEL's text, before any escape
    // lengthens it (#9940 review, audit 7).
    //
    // 日本語
    // 理由ごとの上限は、エスケープで長くなる「前」のモデルのテキストを抑える（#9940 のレビュー、監査 7）。
    return points.length <= DOWNGRADE_REASON_MAX_CHARS
      ? reason
      : `${points.slice(0, DOWNGRADE_REASON_MAX_CHARS).join('').trimEnd()}…`;
  });
  // The total budget is charged against the string that actually POSTS —
  // the joined run, escaped once over the join (backtick runs pair across
  // the `; `, so escaping fragment by fragment both misses openers and
  // mis-prices them). Charging the fragments instead let the join's own
  // `&lt;` expansion run 41% past the budget the accounting believed it
  // had spent (#9940 review, round 30 reverse audit).
  //
  // 日本語
  // 全体の予算は、実際に「投稿される」文字列 — 連結したものを、連結全体に対して一度エスケープしたもの — に対して課す
  // （バッククォートの連続は `; ` をまたいで組になるので、断片ごとにエスケープすると開始を見逃し、値付けも誤る）。代わりに
  // 断片に課していたときは、連結自体による `&lt;` の膨張で、帳簿が使ったと信じていた予算を 41% 超えた（#9940 のレビュー、
  // ラウンド 30 のリバース監査）。
  const downgradeReasons: string[] = [];
  for (const reason of cappedReasons) {
    const next = [...downgradeReasons, reason];
    if (
      [...escapeTagOpeners(next.join('; '))].length >
      DOWNGRADE_REASONS_TOTAL_MAX_CHARS
    ) {
      // Skipped, not `break`: one oversized reason used to drop every
      // shorter one after it while the disclosure blamed the budget for
      // all of them (#9940 review, round 30 reverse audit).
      //
      // 日本語
      // `break` ではなく読み飛ばす: 以前は大きすぎる理由 1 つがその後の短い理由をすべて落とし、しかも開示はそのすべてを予算の
      // せいにしていた（#9940 のレビュー、ラウンド 30 のリバース監査）。
      continue;
    }
    downgradeReasons.push(reason);
  }
  const reasonsLeftOut = cappedReasons.length - downgradeReasons.length;
  const modelId: unknown = input.modelId;
  let footer = '';
  if (attribution) {
    if (typeof modelId !== 'string' || modelId.trim() === '') {
      throw new TypeError(
        'compose-review: modelId is required (the public footer names the reviewing model)',
      );
    }
    if (!isFooterSafeModelId(modelId)) {
      throw new TypeError(
        'compose-review: modelId is interpolated into the public footer ' +
          'verbatim — it must be a single line that does not contain the ' +
          'footer marker',
      );
    }
    footer = reviewFooter(modelId, cliVersion);
    if (modelId.length > MODEL_ID_MAX_CHARS) {
      remediation.push(
        `body budget: modelId was ${modelId.length} characters and was ` +
          `clamped to the footer's ${MODEL_ID_MAX_CHARS}-character cap — ` +
          `the posted attribution is truncated`,
      );
    }
    if (cliVersion.length > MODEL_ID_MAX_CHARS) {
      remediation.push(
        `body budget: cliVersion was ${cliVersion.length} characters and ` +
          `was clamped to the footer's ${MODEL_ID_MAX_CHARS}-character ` +
          `cap — the posted version stamp is truncated`,
      );
    }
  }

  // `C` — every Critical this review posts anywhere, inline or body. Named
  // here because two consumers need it: the verdict below, and the
  // convergence diagnosis, whose `land-and-defer` recommendation turns on
  // exactly this fact. Two derivations of one count is the drift class this
  // file's header exists to prevent — and it is computed HERE, after the
  // last `bodyCriticals.push`, because the stray-marker leg and the
  // script-lint gate both add blockers after the list is declared.
  //
  // 日本語
  // `C` — このレビューがどこか（インラインまたは本文）に投稿するすべての Critical。2 つの利用側が必要とするのでここで名前を
  // 付ける: 下の判定と、収束の診断（その `land-and-defer` の推奨はまさにこの事実で決まる）。一つの件数を 2 回導出するのは、
  // このファイルのヘッダーが防ぐために存在する「ずれ」の類 — そして最後の `bodyCriticals.push` の後の「ここ」で計算する。
  // 迷子マーカーの経路と script-lint ゲートの両方が、一覧の宣言後にブロッカーを足すからである。
  const openCriticals = criticalsInline + bodyCriticals.length;

  // `C` counts every Critical the review posts anywhere — inline or body.
  // `S` counts every *confirmed* Suggestion — anchored, discarded, or dropped
  // as an already-reported duplicate: the verdict reflects the findings the
  // review confirmed, not the ones that anchored or were worth re-posting, so
  // neither dropping every anchor nor every duplicate may upgrade the event
  // to APPROVE.
  //
  // 日本語
  // `C` はレビューがどこか（インラインまたは本文）に投稿するすべての Critical を数える。`S` は「確認済み」のすべての
  // Suggestion — アンカーされたもの、破棄されたもの、報告済みの重複として落としたもの — を数える: 判定はレビューが確認した
  // 指摘を反映するのであって、アンカーできたものや再投稿する価値があったものではないので、アンカーをすべて落としても、
  // 重複をすべて落としても、イベントを APPROVE に格上げすることはできない。
  // 【補足】基本イベントの決め方（C/S 表）: C >= 1 なら REQUEST_CHANGES、そうでなく S >= 1 なら COMMENT、どちらも 0 なら APPROVE。
  const c = openCriticals;
  const s =
    suggestionsInline +
    suggestionsDiscarded +
    suggestionsDroppedAsDuplicates.length;

  const baseEvent: ReviewEvent =
    c >= 1 ? 'REQUEST_CHANGES' : s >= 1 ? 'COMMENT' : 'APPROVE';

  // Caps: states outside this run's confirmed count that forbid an
  // approval. A REQUEST_CHANGES earned by a confirmed Critical is never
  // softened by them.
  //
  // 日本語
  // 上限（caps）: このラウンドの確認済み件数の外にあり、承認を禁じる状態。確認済み Critical によって得た REQUEST_CHANGES が
  // これらで緩められることは決してない。
  // 【補足】cappedBy に入る文字列は上限の種類名。下でイベント決定とアンカーの保留判断（anchorFailsClosed）が読む。
  const cappedBy: string[] = [];
  if (cannotTell.length > 0) cappedBy.push('cannot-tell-existing-critical');
  if (missingReceipts.length > 0) cappedBy.push('chunk-nobody-read');
  if (uncoverable.length > 0 || unplannedDeclared.length > 0) {
    cappedBy.push('uncoverable-chunk');
  }
  if (unreviewed.length + coverageEntries.length > 0) {
    cappedBy.push('unreviewed-dimension');
  }
  if (contextUnavailable) cappedBy.push('context-unavailable');
  if (unlicensedDeferral !== null) cappedBy.push('unlicensed-deferral');
  if (criticalsUnverified) cappedBy.push('criticals-unverified');
  if (findingsUnverifiedAtCompose) {
    cappedBy.push('findings-unverified-at-compose');
  }

  // Is there any doubt that the whole diff was READ? That is a narrower
  // question than "did anything cap the verdict", and it is the only one the
  // incremental anchor needs — see `ledgerMarkerFor`. Every entry counted here
  // is machine-derived (recomputed from the harness's own transcripts a few
  // hundred lines above), never the orchestrator's prose: an agent that made
  // no tool call, one launched without the diff in its prompt, one that never
  // opened it, a chunk with no receipt, a plan or transcript set that could
  // not be read, a context fetch that failed. `budgetEntry` is excluded on
  // purpose — a disclosed budget gap is the ceiling working, and it says
  // something about DEPTH, not about which lines were read.
  //
  // 日本語
  // 差分全体が「読まれた」ことに疑いはあるか？ これは「何かが判定に上限を課したか」より狭い問いで、増分アンカーが必要と
  // するのはこれだけ — `ledgerMarkerFor` を参照。ここで数えるエントリはすべて機械が導出したもの（数百行上でハーネス自身の
  // トランスクリプトから再計算）で、オーケストレーターの散文ではない: ツール呼び出しをしなかったエージェント、プロンプトに
  // 差分が無いまま起動されたもの、差分を一度も開かなかったもの、受領記録の無いチャンク、読めなかった計画やトランスクリプト、
  // 失敗したコンテキスト取得。`budgetEntry` は意図的に除外する — 開示された予算の欠落は天井が働いているということであり、
  // どの行が読まれたかではなく「深さ」について何かを言うものだから。
  const scopeUnproven =
    missingReceipts.length > 0 ||
    uncoverable.length > 0 ||
    unplannedDeclared.length > 0 ||
    contextUnavailable ||
    coverageEntries.some((entry) => entry !== budgetEntry);

  // Is every dimension gap the orchestrator disclosed about DEPTH rather than
  // about which lines were read?
  //
  // Only a role that never reads the diff can answer yes, and it is not a
  // judgement call: the set is derived from the briefs that declare
  // `readsDiff: false` (agent-briefs). On the roster that is Agent 7, whose
  // gap — "the integration suite CI skipped did not run locally" — says
  // nothing about the diff; the Step 6B fix auditor declares it too, but runs
  // after this verdict is composed and never appears in this field.
  //
  // Every OTHER entry is a line-coverage claim wearing dimension prose, and
  // the machine cannot see it: a whole-diff lens that made tool calls, opened
  // files and returned a bare "No issues found" twice is a whiff, the
  // orchestrator's entry is the ONLY detector, and `coverageFromTranscripts`
  // (idle / blind / never-opened) reports nothing. Exempting those from the
  // anchor would let a twice-whiffed Security lens advance the range past the
  // lines it never reviewed — the harm the skill's own paragraph warns about,
  // and the reason the first cut of this exemption was wrong.
  // Read at the DECISION point, not at any earlier one: `unreviewed` is written
  // both before this line (the orchestrator's own entries) and after the
  // snapshot an earlier fix took (the script-lint and layer-audit gates, whose
  // debts are machine-owed line-coverage claims). Reading it here plus the
  // entries the canonical-entry splice removed is the only list that sees
  // every writer.
  //
  // The stop's own relayed entry classifies as DEPTH, and only against the
  // marker. A budget/round-cap stop truncates how many audit PASSES ran over
  // lines whose reading the receipts already prove — the same depth claim the
  // build-and-test exemption rests on — and its verdict cap (`budgetEntry`) is
  // pushed from the marker whether or not the orchestrator relayed the entry.
  // Without this the outcome was relay-dependent: a compliant run (entry
  // relayed, as stderr mandates) withheld the anchor while an identical run
  // that dropped the entry carried it.
  //
  // Exempt on the EXACT machine text, nothing looser. The first cut matched
  // head-plus-phrase, and that shape also covers a genuine line-coverage claim
  // whose whiffed scope IS the reverse audit — `reverse audit — the review
  // time budget ended the round before the chunk-2 relaunch returned
  // evidence` — which the then-substring splice also removed from the
  // rendered body, so the anchor rode past a whiffed audit while the posted
  // review showed only the benign disclosure (both predicates are exact
  // now). The machinery mints its entries from
  // one generator pair, the stderr instruction relays them verbatim, and only
  // that text is exempt: marker-anchored (no marker, no exemption) AND
  // text-anchored (an edited or paraphrased entry withholds — over-withholding
  // is the safe direction).
  //
  // 日本語
  // オーケストレーターが開示した観点の欠落は、どの行が読まれたかではなく、すべて「深さ」についてのものか？
  //
  // yes と答えられるのは差分を一切読まない役割だけで、それは判断の問題ではない: その集合は `readsDiff: false` を宣言する
  // ブリーフ（agent-briefs）から導出される。ロスター上ではそれは Agent 7 で、その欠落 —「CI がスキップした統合テストは
  // ローカルで実行されなかった」— は差分について何も言わない。Step 6B の修正監査者もそれを宣言するが、この判定が組み立て
  // られた後に走るので、このフィールドに現れることはない。
  //
  // それ「以外」のエントリはすべて、観点の散文をまとった行カバレッジの主張であり、機械には見えない: ツール呼び出しをし、
  // ファイルを開き、裸の "No issues found" を 2 回返した差分全体のレンズは空振りであり、オーケストレーターのエントリが
  // 「唯一の」検出器で、`coverageFromTranscripts`（idle / blind / never-opened）は何も報告しない。それらをアンカーから
  // 免除すると、2 回空振りした Security レンズが、レビューしていない行を越えて範囲を進めてしまう — スキル自身の段落が
  // 警告する害であり、この免除の最初の版が誤っていた理由である。
  // 「判断」の時点で読み、それより前のどの時点でも読まない: `unreviewed` はこの行より前（オーケストレーター自身のエントリ）
  // にも、以前の修正が取ったスナップショットの後（script-lint と layer-audit のゲート — その債務は機械が負う行カバレッジの
  // 主張）にも書かれる。ここでそれと、正規エントリの切り取りが取り除いたエントリを読むのが、すべての書き手を見る唯一の一覧である。
  //
  // 停止自身の中継エントリは「深さ」に分類し、それもマーカーに対してだけ。予算/ラウンド上限の停止は、受領記録がすでに
  // 読んだことを証明している行に対して何回の監査「パス」を走らせたかを打ち切るもので — build-and-test の免除が依拠するのと
  // 同じ深さの主張 — その判定の上限（`budgetEntry`）はオーケストレーターがエントリを中継したかどうかにかかわらずマーカーから
  // push される。これが無いと結果が中継に依存していた: 準拠した実行（stderr の指示どおりエントリを中継）はアンカーを保留し、
  // エントリを落とした同一の実行はアンカーを付けた。
  //
  // 免除は機械のテキストの「完全一致」に限り、それより緩いものは無い。最初の版は見出し + 句で一致させたが、その形は、空振りした
  // 範囲がまさにリバース監査である本物の行カバレッジの主張 — `reverse audit — the review time budget ended the round before
  // the chunk-2 relaunch returned evidence` — もカバーしてしまい、当時の部分文字列での切り取りがそれを描画本文からも取り除いた
  // ので、投稿されたレビューが無害な開示だけを示す一方で、アンカーは空振りした監査を越えて進んだ（今はどちらの述語も
  // 完全一致）。仕組みは一組の生成関数からエントリを発行し、stderr の指示はそれをそのまま中継し、そのテキストだけが免除される:
  // マーカーに紐付き（マーカーが無ければ免除なし）かつテキストに紐付く（編集・言い換えたエントリは保留させる — 過剰な保留は
  // 安全な方向）。
  const isRelayedStopEntry = (entry: string): boolean =>
    canonicalStopEntries?.has(entry.trim()) ?? false;
  const dimensionGapsAreDepthOnly = [
    ...unreviewed,
    ...splicedForBudgetPhrase,
  ].every((entry) => isNonDiffDimensionGap(entry) || isRelayedStopEntry(entry));

  const diagnosis = convergence
    ? diagnoseConvergence({
        // Clamped like every other public round surface in this function —
        // the ledger marker stamp and the deferred-posture clause both clamp
        // identically. An unclamped `+1` at the cap names round 10001 in the
        // posted prose beside a marker stamping 10000, with this round's own
        // findings stamped `R10000-*`.
        //
        // 日本語
        // この関数の他のすべての公開されるラウンドの面と同様にクランプする — 台帳マーカーの刻印も先送り姿勢の節も同一にクランプする。
        // 上限でクランプしない `+1` は、10000 を刻むマーカーの横で投稿散文にラウンド 10001 を名指し、このラウンド自身の指摘は
        // `R10000-*` と刻まれることになる。
        round: Math.min(prevRound + 1, LEDGER_MAX_ROUND),
        // The SAME count the marker and the VOLUME line carry, not a second
        // derivation of it.
        //
        // 日本語
        // マーカーと VOLUME 行が運ぶのと「同じ」件数であり、その 2 回目の導出ではない。
        posted: postedInline,
        prev: convergence.prev,
        drafts: draftedFindingsOf(input.draftedComments),
        // The fail-closed leg the mint's comment names: cappedBy and
        // scopeUnproven are only known here, after the body's caps were
        // computed, so this is where the gate applies for the note — the
        // marker applies the same predicate for the record (ledgerMarkerFor),
        // and the two cannot disagree about what closed.
        //
        // 日本語
        // 発行処理のコメントが名指すフェイルクローズの条件: cappedBy と scopeUnproven は本文の上限を計算した後のここでしか分からない
        // ので、注記のためのゲートはここで適用する — マーカーは記録のために同じ述語を適用し（ledgerMarkerFor）、両者が何が
        // クローズしたかで食い違うことはない。
        ...(convergence.closuresThisRound === undefined ||
        anchorFailsClosed(cappedBy, scopeUnproven, dimensionGapsAreDepthOnly)
          ? {}
          : { closuresThisRound: convergence.closuresThisRound }),
        ...(convergence.thisRoundFindings === undefined
          ? {}
          : { thisRoundFindings: convergence.thisRoundFindings }),
        ...(convergence.floor === undefined
          ? {}
          : { floor: convergence.floor }),
        ...(convergence.criticalFloorKind === undefined
          ? {}
          : { criticalFloorKind: convergence.criticalFloorKind }),
        // Passed ONLY when this round established BOTH what it reviewed and
        // what blockers remain. `land-and-defer` rests on one inference —
        // "a Critical in the previous work list this round does not re-post
        // was fixed" — and every leg below is a state where that inference
        // is unsound, so the module's own "an absent count is not a count of
        // none" rule withholds the code.
        //
        // Named in ONE place because they were added one at a time over
        // three review rounds, and each addition left the previous rationale
        // describing a gate that no longer existed:
        //
        // - `anchorFailsClosed`: the round cannot certify the lines it read
        //   — unproven scope, a whiffed dimension, or any verdict cap other
        //   than an unreviewable one. Prior-round Criticals sitting in the
        //   territory nobody re-read are then "not re-posted" for a reason
        //   that is not "fixed". Read through the marker's OWN predicate so
        //   a leg added there cannot be forgotten here — and it already
        //   SUBSUMES the two blocker states this gate first listed
        //   separately: `cannot-tell-existing-critical` and
        //   `findings-unverified-at-compose` are both caps, and neither is
        //   `unreviewed-dimension`, so each fails the predicate on its own.
        //   Listing them again would be dead conjuncts that read as extra
        //   protection.
        // - a work list that is not COMPLETE: shed entries are unknown, so a
        //   Critical that fell out of the ledger is neither re-posted nor
        //   ruled on. The same flag the freshness rule already reads.
        // - a PURE-FOREIGN list (foreign, not merged over this account's
        //   own): this account's entries are in no work list at all, so its
        //   own open Criticals cannot be re-posted.
        // - an ANONYMOUSLY ADOPTED list: the persist seam's record that the
        //   findings were adopted with no identity to vouch them. The same
        //   leg the closure mint reads — the list walks like a pure-foreign
        //   one through every absence inference.
        // - an UNACCOUNTED re-post: a deferral or reroute entry this round
        //   posted bears no id the recovered work list held, so a vanished
        //   Critical may be the claim it re-voices. The caller's mint fails
        //   closed over the same state.
        //
        // Passed anyway, the body carries "no Critical is open" beside its
        // own disclosure of what it could not read, and the artifact tells a
        // machine consumer to merge.
        //
        // 日本語
        // このラウンドが、何をレビューしたかと、どのブロッカーが残っているかの「両方」を確立したときにだけ渡す。`land-and-defer` は
        // 一つの推論 —「前の作業リストにあってこのラウンドが再投稿しない Critical は修正された」— に依拠し、下の各条件はその推論が
        // 成り立たない状態なので、モジュール自身の「無い件数はゼロ件ではない」規則がコードを保留する。
        //
        // 条件を「一か所」で名指すのは、3 回のレビューラウンドにわたって一つずつ追加され、追加のたびに前の根拠がもはや存在しない
        // ゲートを説明したまま残ったからである:
        //
        // - `anchorFailsClosed`: ラウンドが読んだ行を認証できない — 範囲が未証明、観点の空振り、またはレビュー不能なもの以外の
        // 判定の上限。誰も読み直さなかった領域にある前ラウンドの Critical は、「修正された」以外の理由で「再投稿されない」ことになる。
        // マーカー「自身の」述語を通して読むので、そこに追加された条件がここで忘れられることはない — そしてそれは、このゲートが
        // 最初に別々に列挙していた 2 つのブロッカー状態をすでに「包含」している: `cannot-tell-existing-critical` と
        // `findings-unverified-at-compose` はどちらも上限で、どちらも `unreviewed-dimension` ではないので、それぞれ単独で述語を
        // 満たさない。再列挙すると、追加の防御に見える死んだ論理積になる。
        // - 「完全」でない作業リスト: 落とされたエントリは不明なので、台帳から落ちた Critical は再投稿も裁定もされない。鮮度の
        // 規則がすでに読むのと同じフラグ。
        // - 純粋に他者の（PURE-FOREIGN）リスト（他者のもので、このアカウント自身のものの上にマージされていない）: このアカウントの
        // エントリはどの作業リストにも無いので、自身の未解決 Critical は再投稿されえない。
        // - 匿名で採用された（ANONYMOUSLY ADOPTED）リスト: 指摘が保証する識別子なしに採用されたという永続化の継ぎ目の記録。
        // クローズの発行が読むのと同じ条件 — このリストは、無いことからのあらゆる推論で純粋に他者のものと同様に振る舞う。
        // - 説明のつかない（UNACCOUNTED）再投稿: このラウンドが投稿した先送りや付け替えのエントリが、復元した作業リストが持って
        // いた id を何も持たないので、消えた Critical はそれが言い直しているクレームかもしれない。呼び出し側の発行も同じ状態で
        // フェイルクローズする。
        //
        // それでも渡すと、本文は読めなかったものについての自身の開示の横に「未解決の Critical は無い」と書き、成果物は機械の
        // 利用側にマージせよと伝えてしまう。
        ...(!anchorFailsClosed(
          cappedBy,
          scopeUnproven,
          dimensionGapsAreDepthOnly,
        ) &&
        convergence.prev.complete === true &&
        !(
          convergence.prev.foreign === true && convergence.prev.merged !== true
        ) &&
        convergence.prev.anonymousAdoption !== true &&
        convergence.repostUnidentified !== true
          ? { openCriticals }
          : {}),
      })
    : null;
  // A fact about the round, not about the diagnosis: it rides in the marker
  // whether or not a signal fired, because the NEXT round's trend needs this
  // round's point either way.
  //
  // 日本語
  // 診断ではなくラウンドについての事実: 信号が発火したかどうかにかかわらずマーカーに乗る。「次の」ラウンドの傾向は、どちらに
  // せよこのラウンドの点を必要とするからである。
  const carriedIds = convergence
    ? new Set(
        convergence.prev.findings
          .map((f) => f?.id)
          .filter((id): id is string => typeof id === 'string'),
      )
    : undefined;
  const postedFresh =
    volumeOf(
      draftedFindingsOf(input.draftedComments).filter((d) =>
        isFreshDraft(
          d,
          Math.min(prevRound + 1, LEDGER_MAX_ROUND),
          carriedIds,
          convergence?.prev.complete === true,
        ),
      ).length,
    ) ?? 0;
  const convergenceNote = diagnosis
    ? renderConvergenceDiagnosis(diagnosis)
    : undefined;
  const recommendations = diagnosis ? recommendationsFor(diagnosis) : undefined;
  // The persistently-critical residual-risk signal (#9410): computed, never
  // decided. Computed HERE, beside the observation's own derivation, for two
  // reasons that now coincide. It counts every Critical this round stands
  // behind, and `bodyCriticals` is only complete once the relocated push and
  // the script-lint gate push have both joined it — the SAME array, with the
  // SAME semantics, the verdict's `c` counts below; a count taken before
  // them read a gate-only round (a standing deterministic [lint] blocker the
  // floor can never converge) as standing behind zero Criticals, so the
  // advisory the shape exists to surface never fired on it (#9526). And its
  // window runs on `postedFresh`, which is derived here. The persistence
  // half, the fresh pair, the recorded floor and the backlog all come off
  // the SAME recovered predecessor the loop-settling observation above
  // reads, so the two features cannot disagree about what a round held.
  // Advisory only: it cannot move the event or cap the verdict; it only
  // surfaces.
  //
  // Every input degrades open to "no assessment" WITH ONE EXCEPTION, stated
  // here because a blanket claim is the kind of false record this module
  // polices. Two facts are read off the predecessor's work-list by ABSENCE —
  // "no Suggestion in it, so the floor was enforcing" and "the backlog is
  // not shrinking" — and a list the marker's byte budget SHORTENED can only
  // lose entries, so both lean toward firing. The gate is not restored for
  // it (a whole-list requirement would silence the advisory on exactly the
  // deep-work-list rounds it exists for, which are the rounds that get
  // shortened); `prevTruncated` rides instead, and the paragraph discloses
  // that those two readings came off an incomplete list.
  // A PURE-FOREIGN work-list is a stranger's, not a shortened version of
  // this account's. Recovery adopts the highest-round marker whoever posted
  // it, and where that marker was NOT merged over this account's own
  // findings, this account's entries are in no work list at all — the same
  // state `openCriticals` above refuses to infer across, for the same
  // reason. Every prev-round fact this signal reads comes off that list, so
  // reading it there let a stranger's Criticals stand in for this account's:
  // an own round-6 marker that was a clean LGTM, a foreign same-round marker
  // carrying Criticals and no Suggestions winning recovery, and one Critical
  // drafted this round were enough to publish "Criticals stood in the
  // previous round's work-list and stand again this round —
  // land-with-residual-risk" over this account's own LGTM (#9526).
  //
  // Merged foreign lists are NOT withheld: the union keeps this account's
  // own certified entries under their own ids, which is exactly the part
  // that makes the list speak for this account again.
  //
  // 日本語
  // 持続的に critical な残留リスクの信号（#9410）: 計算するが、決して判断しない。観察自身の導出の横の「ここ」で計算する理由は、
  // 今では一致する 2 つ。これはこのラウンドが支持するすべての Critical を数え、`bodyCriticals` は移し替えの push と script-lint
  // ゲートの push の両方が合流して初めて完全になる — 下で判定の `c` が数えるのと「同じ」配列、「同じ」意味論。それより前に
  // 取った件数は、ゲートだけのラウンド（下限では決して収束させられない、有効な決定的 [lint] ブロッカー）を、Critical ゼロ件を
  // 支持していると読んでしまい、この形が表に出すために存在する助言がそこで決して発火しなかった（#9526）。そしてその窓は
  // ここで導出される `postedFresh` で動く。持続性の半分、fresh の組、記録された下限、積み残しは、上のループ収束の観察が読む
  // のと「同じ」復元した前ラウンドから取るので、2 つの機能があるラウンドが何を持っていたかで食い違うことはない。助言のみ:
  // イベントを動かすことも判定に上限を課すこともできず、表に出すだけ。
  //
  // すべての入力は「評価なし」へとオープン側に劣化するが「一つ例外がある」。包括的な主張こそこのモジュールが取り締まる誤った
  // 記録の類なので、ここで明記する。2 つの事実を前ラウンドの作業リストから「無いこと」によって読む —「Suggestion が無いので
  // 下限は強制していた」と「積み残しが縮んでいない」— が、マーカーのバイト予算が「短くした」リストはエントリを失うことしか
  // できないので、どちらも発火する方向に傾く。そのためにゲートは戻さない（リスト全体を要求すると、まさにこの助言が対象とする
  // 深い作業リストのラウンド — 短くされるのはそういうラウンド — で助言を沈黙させてしまう）。代わりに `prevTruncated` を乗せ、
  // 段落がその 2 つの読みが不完全なリストから取ったものだと開示する。
  // 純粋に他者の（PURE-FOREIGN）作業リストは見知らぬ人のもので、このアカウントのものを短くしたものではない。復元は誰が投稿
  // したかにかかわらず最も大きいラウンドのマーカーを採用し、そのマーカーがこのアカウント自身の指摘の上にマージされて「いない」
  // 場合、このアカウントのエントリはどの作業リストにも無い — 上の `openCriticals` が同じ理由でそれをまたいで推論することを
  // 拒否するのと同じ状態。この信号が読む前ラウンドの事実はすべてそのリストから取るので、そこで読むと見知らぬ人の Critical が
  // このアカウントのものの代わりになってしまった: クリーンな LGTM だった自分のラウンド 6 のマーカー、Critical を持ち Suggestion
  // の無い他者の同ラウンドのマーカーが復元で勝ち、このラウンドで起草された Critical が 1 件 — それだけで、このアカウント自身の
  // LGTM の上に「Critical が前ラウンドの作業リストにあり、このラウンドでも再び有効 — land-with-residual-risk」と公開するのに
  // 十分だった（#9526）。
  //
  // マージされた他者のリストは保留「しない」: 和集合はこのアカウント自身の認証済みエントリを自身の id のまま保ち、それこそが
  // リストを再びこのアカウントの代弁者にする部分だからである。
  const pureForeignPrev =
    convergence?.prev.foreign === true && convergence?.prev.merged !== true;
  const residualRisk = convergenceAssessment({
    // The persistence half, read straight off the recovered work list rather
    // than off a flag derived beside it: `prev.findings` is already gated on
    // the round (a round-0 work list is no work list) and already through the
    // ledger's own admission test, and a second derivation would be free to
    // drift from the list the observation clusters over. A list the marker's
    // byte budget truncated may have shed the very Critical that proves
    // persistence — that costs a missed advisory, which is the fail-safe
    // direction and the direction every other conjunct degrades in too.
    //
    // 日本語
    // 持続性の半分。横で導出したフラグからではなく、復元した作業リストから直接読む: `prev.findings` はすでにラウンドを条件と
    // しており（ラウンド 0 の作業リストは作業リストではない）、台帳自身の受け入れテストも通っている。2 回目の導出は、観察が
    // クラスタ化するリストからずれうる。マーカーのバイト予算が切り詰めたリストは、持続性を証明するまさにその Critical を落として
    // いるかもしれない — その代償は助言の見逃しであり、それはフェイルセーフの方向で、他のすべての論理積が劣化する方向でもある。
    prevHadCritical:
      pureForeignPrev || !convergence
        ? undefined
        : convergence.prev.findings.some((f) => f.sev === 'C') || undefined,
    // The floor-engagement conjunct is computed by the SAME predicate the
    // enforcement backstop keys on (#9410): the advisory's "the floor will
    // not converge it" claim is provable only where the floor is actually
    // running, so a pre-engagement round degrades open to silence. The
    // ENFORCEMENT reading, not the reporting one beside it — the claim is
    // about Suggestions actually having been moved out of the posting set,
    // not about the posture the round describes itself as running. Taken
    // from the caller's one computation, signal trigger included (#9903):
    // re-derived here it would miss the early engagement, and the advisory
    // would claim the floor cannot converge a loop it is already stemming.
    //
    // 日本語
    // 下限の発動の論理積は、強制の安全網がキーにするのと「同じ」述語で計算する（#9410）: 助言の「下限ではこれを収束させられない」
    // という主張は、下限が実際に動いている場合にしか証明できないので、発動前のラウンドはオープン側（沈黙）に劣化する。横の
    // 報告側ではなく強制側の読み — 主張は、ラウンドが自分を実行中だと説明する姿勢についてではなく、Suggestion が実際に投稿集合
    // から移されたことについてのものだから。呼び出し側の一度の計算から取り、信号トリガーも含む（#9903）: ここで再導出すると
    // 早期の発動を見逃し、助言が、下限がすでに食い止めているループを収束させられないと主張してしまう。
    floorEngaged:
      convergence?.floorEnforcementEngaged ??
      criticalFloorInEffect(
        input.severityFloor,
        input.contextUnavailable === true,
        prevRound,
      ),
    thisCriticals: criticalsInline + bodyCriticals.length,
    // The FRESH counts, not the posting totals — the number this file's own
    // `postedFresh` docstring calls "the number the convergence trend runs
    // on ... so the next round can compare like with like". Step 6 re-posts
    // every standing Critical under its original id, so the total only ever
    // rises: measured on totals a loop whose new findings fell 5 -> 4 still
    // posted MORE comments than the round before, and the advisory fired
    // "the severity floor will not converge it" over a converging loop.
    // The same pair the observation above trends on, so the two features
    // cannot disagree about what this round produced.
    //
    // 日本語
    // 投稿総数ではなく「fresh」の件数 — このファイル自身の `postedFresh` の docstring が「収束傾向の計算に使う数 … 次のラウンドが
    // 同種のもの同士を比較できるよう」と呼ぶ数。Step 6 は有効なすべての Critical を元の id で再投稿するので、総数は増える一方:
    // 総数で測ると、新しい指摘が 5 -> 4 と減ったループでも前ラウンドより「多く」のコメントを投稿し、収束しつつあるループの上で
    // 助言が「重大度の下限ではこれは収束しない」と発火した。上の観察が傾向を取るのと同じ組なので、2 つの機能がこのラウンドが
    // 何を生んだかで食い違うことはない。
    fresh: postedFresh,
    prevFresh: convergence?.prev.fresh,
    // Off the same recovered predecessor — the marker records the floor its
    // round ran under, and the observation above compares the pair for
    // exactly this reason.
    //
    // 日本語
    // 同じ復元した前ラウンドから — マーカーはそのラウンドが実行されたときの下限を記録し、上の観察はまさにこの理由でその組を比較する。
    prevFloor: convergence?.prev.floor,
    // The stamp above is the REPORTING reading and folds an absent floor to
    // `auto`, so it says `c` on a round >= 6 the enforcement backstop never
    // touched. A Suggestion still standing in that round's work-list is the
    // fact the stamp cannot carry: enforcement moves drafted Suggestions out
    // of the posting set before the marker is built, so its presence means
    // the floor was not running (#9526).
    //
    // 日本語
    // 上の刻印は報告側の読みで、無い下限を `auto` に畳み込むので、強制の安全網が一度も触れていないラウンド >= 6 でも `c` と言う。
    // そのラウンドの作業リストに Suggestion がまだ有効なまま残っていることは、刻印が運べない事実である: 強制はマーカーを構築する
    // 前に起草された Suggestion を投稿集合から移すので、それが存在することは下限が動いていなかったことを意味する（#9526）。
    prevPostedSuggestion:
      convergence && !pureForeignPrev
        ? convergence.prev.findings.some((f) => f.sev === 'S')
        : undefined,
    // The standing backlog, counted off the same recovered work-list the
    // persistence half reads. It is what keeps the fresh window honest at
    // its blind spot: a round finding nothing new while the author clears
    // blockers sits at fresh 0 against fresh 0, and only the Critical count
    // falling says the loop is moving.
    //
    // 日本語
    // 有効な積み残し。持続性の半分が読むのと同じ復元した作業リストから数える。これが fresh の窓をその死角で正直に保つ: 作者が
    // ブロッカーを片付けている間に何も新しく見つけないラウンドは fresh 0 対 fresh 0 で、ループが動いていると言えるのは Critical の
    // 件数が減ることだけである。
    prevCriticals:
      convergence && !pureForeignPrev
        ? convergence.prev.findings.filter((f) => f.sev === 'C').length
        : undefined,
    // Not a conjunct — it decides nothing about whether the signal fires.
    // It is what lets the paragraph qualify the two readings it takes off
    // that list's ABSENCES ("no Suggestion, so the floor enforced"; "the
    // backlog is not shrinking"), which are the two inputs that lean toward
    // firing when the marker's byte budget shortened the list.
    //
    // 日本語
    // 論理積ではない — 信号が発火するかどうかについては何も決めない。段落が、そのリストの「無いこと」から取る 2 つの読み
    // （「Suggestion が無いので下限は強制していた」「積み残しが縮んでいない」）を修飾できるようにするためのもの。それらは、
    // マーカーのバイト予算がリストを短くしたときに発火する方向に傾く 2 つの入力である。
    prevTruncated:
      convergence && !pureForeignPrev ? convergence.prev.truncated : undefined,
  });

  // 【補足】ここからイベントの最終決定: 1) 上限があれば APPROVE→COMMENT、2) 停止の再裁定なら APPROVE→COMMENT、
  // 3) 検証できない Critical だけによる REQUEST_CHANGES→COMMENT、4) presubmit による格下げ。
  let event: ReviewEvent = baseEvent;
  if (event === 'APPROVE' && cappedBy.length > 0) event = 'COMMENT';
  // A stop re-rule that cleared every blocker still reviewed NOTHING new —
  // it re-ruled old findings on a tree the capture certified unchanged. A
  // Comment passes `--fail-on request-changes` exactly like an Approve
  // would, without claiming a review that never ran.
  //
  // 日本語
  // すべてのブロッカーを解消した停止の再裁定も、新しいものは「何も」レビューしていない — キャプチャが変更なしと認証した
  // ツリーの上で古い指摘を再裁定しただけ。Comment は Approve と同様に `--fail-on request-changes` を通るが、実行されなかった
  // レビューを主張しない。
  if (stopReRuleGranted && event === 'APPROVE') event = 'COMMENT';
  // The caps that reach a Request changes — because they remove the premise
  // the never-soften rule stands on. "A REQUEST_CHANGES earned by a
  // confirmed Critical is never softened" presumes CONFIRMED, and these
  // flags are precisely the statement that the confirmation is missing:
  // `criticalsUnverified` says no verifier ever ruled (the delivery floor),
  // `findingsUnverifiedAtCompose` says the findings file itself still
  // carries `— [unverified]` tags at compose time. The header's own
  // principle — an unverified finding must not become a public blocker (the
  // false "leaks tokens" Critical is the exact harm) — was mechanics for
  // the Approve row only, and a real bot review shipped through the gap: a
  // CHANGES_REQUESTED on an external contributor's PR (#7166) whose one
  // Critical the body itself disclosed as unverified. The findings still
  // post, disclosed; the review just may not BLOCK on a claim nobody
  // confirmed. Manipulation check: a run that wants an Approve gains
  // nothing here (the same flags cap Approve), and a run that wants to
  // block without verifying now cannot.
  // …unless a DETERMINISTIC Critical also rides the review: a `[build]`/
  // `[test]` finding is pre-confirmed, its Request changes is earned with or
  // without a verifier, and softening it alongside its unverified sibling
  // would un-block a confirmed build failure. The unverified ones stay
  // disclosed either way. The tag flag also needs a non-deterministic
  // Critical in the payload before it softens: when nothing posted owed a
  // verifier, a tag on an entry the report did not confirm blocks nothing.
  //
  // 日本語
  // Request changes にまで及ぶ上限 — それらは「緩めない」規則が立つ前提を取り除くからである。「確認済み Critical によって得た
  // REQUEST_CHANGES は決して緩めない」は「確認済み」を前提とし、これらのフラグはまさにその確認が欠けているという言明:
  // `criticalsUnverified` はどの検証者も裁定しなかった（成果物の下限）と言い、`findingsUnverifiedAtCompose` は compose の時点で
  // 指摘ファイル自体がまだ `— [unverified]` タグを持つと言う。ヘッダー自身の原則 — 未検証の指摘を公開のブロッカーにしては
  // ならない（「トークンを漏らす」という誤った Critical がまさにその害） — は Approve の行だけの仕組みになっていて、実際の
  // ボットのレビューがその隙間を抜けて出荷された: 外部コントリビューターの PR（#7166）への CHANGES_REQUESTED で、その唯一の
  // Critical は本文自身が未検証と開示していた。指摘は開示付きで引き続き投稿される。ただ、誰も確認していない主張でブロック
  // してはならないだけ。操作のチェック: Approve が欲しい実行はここで何も得ず（同じフラグが Approve に上限を課す）、検証せずに
  // ブロックしたい実行は今はそれができない。
  // …ただし「決定的な」Critical もレビューに乗っている場合は別: `[build]`/`[test]` の指摘は事前確認済みで、その Request changes は
  // 検証者の有無にかかわらず正当であり、未検証の兄弟と一緒に緩めると確認済みのビルド失敗のブロックを外してしまう。未検証の
  // ものはどちらにせよ開示されたまま。タグのフラグも、緩める前にペイロード中に決定的でない Critical が必要: 投稿されるものが
  // どれも検証者を必要としないなら、レポートが確認しなかったエントリのタグは何もブロックしない。
  const deterministicBodyCriticals =
    bodyCriticals.length - nonDeterministicBodyCriticals;
  if (
    event === 'REQUEST_CHANGES' &&
    (criticalsUnverified ||
      (findingsUnverifiedAtCompose && criticalsNeedingVerify >= 1)) &&
    deterministicBodyCriticals === 0
  ) {
    event = 'COMMENT';
  }

  // Presubmit downgrades apply after the caps and only when the verdict they
  // name was the one on the table — `baseEvent` is the row before every cap,
  // so a softening cap that ran first cannot erase the presubmit's reasons.
  // Never on a granted stop re-rule: no presubmit ran this round (no agents
  // did), so `input.presubmit` can only be stale or forged there — and a
  // model-written `downgradeRequestChanges: true` was the one softening
  // channel the grant did not machine-check, moving a certified-standing
  // blocker to COMMENT and exit 0 under `--fail-on request-changes`.
  //
  // 日本語
  // presubmit の格下げは上限の後に、しかもそれが名指す判定がテーブル上にあった場合にだけ適用する — `baseEvent` はすべての上限の
  // 前の行なので、先に走った緩和の上限が presubmit の理由を消すことはできない。付与された停止の再裁定では決して適用しない:
  // このラウンドでは presubmit は走っておらず（エージェントも走っていない）、そこでの `input.presubmit` は古いか偽造でしかありえない
  // — そしてモデルが書いた `downgradeRequestChanges: true` は、付与処理が機械的に検査していなかった唯一の緩和経路で、認証済みの
  // 有効なブロッカーを COMMENT に移し、`--fail-on request-changes` の下で終了コード 0 にしてしまった。
  let downgraded = false;
  let downgradedFrom: 'Approve' | 'Request changes' | null = null;
  if (
    !stopReRuleGranted &&
    (event === 'APPROVE' || (baseEvent === 'APPROVE' && event === 'COMMENT')) &&
    downgradeApprove
  ) {
    event = 'COMMENT';
    downgraded = true;
    downgradedFrom = 'Approve';
  } else if (
    !stopReRuleGranted &&
    (event === 'REQUEST_CHANGES' ||
      (baseEvent === 'REQUEST_CHANGES' && event === 'COMMENT')) &&
    downgradeRequestChanges
  ) {
    // A softening cap moved the event first, but the presubmit
    // still ruled: without this arm its reasons (self-PR, failing CI) would
    // silently vanish from the body whenever both held. The verdict line
    // keeps the unverified sentence — the more fundamental defect — and the
    // body's downgrade clause carries the presubmit reasons.
    //
    // 日本語
    // 緩和の上限が先にイベントを動かしたが、presubmit も裁定した: この分岐が無いと、両方が成り立つときは常にその理由（自分の PR、
    // CI の失敗）が本文から黙って消えてしまう。判定行は未検証の文 — より根本的な欠陥 — を保ち、本文の格下げの節が presubmit の
    // 理由を運ぶ。
    event = 'COMMENT';
    downgraded = true;
    downgradedFrom = 'Request changes';
  }

  // Candidates the pre-verify carried-ledger dedup set aside (issue #10105) —
  // read from the report the Step 4 command wrote, the same
  // model-out-of-the-loop shape as `scriptLintGate` but non-capping: nothing
  // is owed, so an absent or stale report renders nothing. Only validated ids
  // are quoted (the titles are model-written and stay in the report), so this
  // block needs none of the sanitation the model-written lists above get.
  // Read ABOVE the low-signal gate: its carve-out turns on the set-aside
  // count, and the rendering below only formats what this reads.
  //
  // 日本語
  // 検証前の持ち回り台帳の重複排除が脇に置いた候補（issue #10105） — Step 4 のコマンドが書いたレポートから読む。
  // `scriptLintGate` と同じ「モデルをループの外に置く」形だが上限は課さない: 何も負っていないので、レポートが無い・古い場合は
  // 何も描画しない。引用するのは検証済みの id だけ（タイトルはモデルが書いたものでレポートに残る）なので、このブロックには
  // 上のモデルが書いた一覧が受ける無害化は一切要らない。low-signal ゲートより「上」で読む: その除外は脇に置いた件数で決まり、
  // 下の描画はこれが読んだものを整形するだけ。
  const ledgerDedup: ReturnType<typeof ledgerDedupFacts> = input.planPath
    ? ledgerDedupFacts(input.planPath)
    : { droppedCount: 0, ids: [] };

  // A zero-finding Approve over a non-trivial source diff is disclosed, not
  // capped. Every gate above proves the agents READ the diff; none proves the
  // review could tell good code from bad, and a dogfooded weak-model run
  // drafted nothing from all of its agents on a diff where stronger runs found
  // a verified blocker — then composed a bare confident Approve. The verdict
  // stands (nothing was found, and a cap would punish every genuinely clean
  // diff), but the verdict line must say which kind of Approve this is.
  // "Non-trivial" is measured in the plan's own risk metric (`srcDiffLines`,
  // the field the topology is chosen from), so a docs-only or typo-class diff
  // keeps its bare Approve — there, finding nothing is the expected outcome.
  //
  // 日本語
  // 自明でないソース差分に対する指摘ゼロ件の Approve は、上限ではなく開示する。上のすべてのゲートはエージェントが差分を「読んだ」
  // ことを証明するが、レビューが良いコードと悪いコードを見分けられたことはどれも証明しない。実際、ドッグフーディングでの弱い
  // モデルの実行が、より強い実行なら検証済みブロッカーを見つけた差分に対し、全エージェントから何も起草せず — 自信満々の Approve
  // を組み立てた。判定は有効なまま（何も見つからなかったのであり、上限を課すと本当にクリーンな差分をすべて罰してしまう）だが、
  // 判定行はこれがどんな種類の Approve なのかを言わなければならない。「自明でない」は計画自身のリスク指標（`srcDiffLines`、
  // topology の選択に使うフィールド）で測るので、ドキュメントのみや誤字クラスの差分は裸の Approve を保つ — そこでは何も
  // 見つからないのが想定どおりの結果だからである。
  let lowSignal: ComposeReviewResult['lowSignal'] = null;
  // A deferrals-only APPROVE is not low signal: the agents DID report
  // findings — this run recorded them as deferred — and the low-signal
  // sentence's whole claim is that none reported any. A dedup-only APPROVE
  // is the same shape one step earlier: the agents reported findings the
  // round set aside as already carried, so "none reported a finding" would
  // contradict the disclosure two lines below it.
  //
  // 日本語
  // 先送りだけの APPROVE は low signal ではない: エージェントは指摘を「報告した」— この実行がそれを先送りとして記録した —
  // のであり、low-signal の文の主張のすべては、誰も何も報告しなかったということだから。重複排除だけの APPROVE は 1 段手前の
  // 同じ形: エージェントは、ラウンドがすでに持ち回り済みとして脇に置いた指摘を報告したので、「誰も指摘を報告しなかった」は
  // その 2 行下の開示と矛盾してしまう。
  if (
    event === 'APPROVE' &&
    input.planPath &&
    deferredSuggestions.length === 0 &&
    ledgerDedup.droppedCount === 0
  ) {
    let plan: RosterPlan | undefined;
    try {
      plan = JSON.parse(readFileSync(input.planPath, 'utf8')) as RosterPlan;
    } catch {
      // Unreadable plan, no disclosure — the coverage gate owns plan validity. （計画が読めない場合は開示しない — 計画の妥当性はカバレッジゲートの担当）
    }
    // A malformed repositoryContext inside an otherwise-readable plan is NOT
    // swallowed here: requiredAgents throws, fail-closed like every other
    // consumer of the field. On a real APPROVE the coverage gate already
    // validated it.
    //
    // 日本語
    // それ以外は読める計画の中の不正な repositoryContext は、ここでは握りつぶさ「ない」: requiredAgents が例外を投げ、そのフィールドの
    // 他のすべての利用側と同様にフェイルクローズする。本当の APPROVE では、カバレッジゲートがすでにそれを検証している。
    if (plan) {
      const src = Number(plan.srcDiffLines ?? 0);
      if (src > LOW_SIGNAL_SRC_DIFF_LINES) {
        lowSignal = { agents: requiredAgents(plan).length, srcDiffLines: src };
      }
    }
  }

  // Every finding this review emits is anchored to a `file:line` inside the
  // current diff, so it can report where an approach leaks but never that a
  // different approach would retire all of the leaks at once. When a change
  // has taken many rounds AND grown several times over while doing so, that
  // limit is worth stating out loud to the human deciding what happens next —
  // otherwise the only reading available is "keep patching".
  //
  // Advisory by construction: it is not a finding (findings are what the
  // autofix loop consumes, which is the pattern this exists to interrupt), it
  // adds no cap, and it never moves the event.
  //
  // 日本語
  // このレビューが出す指摘はすべて現在の差分内の `file:line` にアンカーされるので、アプローチのどこから漏れているかは報告できても、
  // 別のアプローチならすべての漏れを一度に解消できるとは決して言えない。変更が多くのラウンドを重ね、「かつ」その間に何倍にも
  // 膨らんだときは、その限界を、次に何をするかを決める人間に声に出して伝える価値がある — さもないと読める唯一の解釈は
  // 「パッチを当て続けよ」になってしまう。
  //
  // 構造上は助言: 指摘ではなく（指摘は autofix ループが消費するもので、これはそのパターンを中断するために存在する）、上限も
  // 足さず、イベントも決して動かさない。
  let approachSignal: ComposeReviewResult['approachSignal'] = null;
  // An APPROVE is convergence. Telling a converging PR to reconsider itself is
  // the loudest false positive available, and it would contradict the posture
  // that composes a deferrals-only late Approve on purpose.
  //
  // 日本語
  // APPROVE は収束である。収束しつつある PR に自身を見直せと言うのは最もうるさい誤検知であり、意図的に先送りだけの遅い Approve
  // を組み立てる姿勢とも矛盾してしまう。
  if (baseEvent !== 'APPROVE' && prevSrc0 > 0 && input.planPath) {
    // Same clamp as the ledger marker stamp and the deferred-suggestions
    // clause: a side file at the cap is representable and carries forward, so
    // an unclamped +1 would print a round the marker in the same body denies.
    //
    // 日本語
    // 台帳マーカーの刻印や先送り提案の節と同じクランプ: 上限ちょうどのサイドファイルは表現可能で持ち越されるので、クランプしない
    // +1 は、同じ本文中のマーカーが否定するラウンドを出力してしまう。
    const round = Math.min(prevRound + 1, LEDGER_MAX_ROUND);
    const rounds =
      operatorReviewSettings().approachRounds ?? APPROACH_ROUNDS_DEFAULT;
    if (round >= rounds) {
      let src = 0;
      try {
        const plan = JSON.parse(readFileSync(input.planPath, 'utf8')) as {
          srcDiffLines?: unknown;
          fullSrcDiffLines?: unknown;
          incremental?: { effective?: unknown };
        };
        src = Number(
          plan.fullSrcDiffLines ??
            (plan.incremental?.effective === true
              ? 0
              : (plan.srcDiffLines ?? 0)),
        );
      } catch {
        // Unreadable plan, no disclosure — same posture as `lowSignal`. （計画が読めなければ開示しない — `lowSignal` と同じ姿勢）
      }
      const growth = src / prevSrc0;
      // The absolute floor reuses the module's existing "non-trivial diff"
      // threshold: tripling a 12-line diff is not the shape this describes.
      //
      // 日本語
      // 絶対的な下限はモジュール既存の「自明でない差分」の閾値を再利用する: 12 行の差分が 3 倍になっても、これが説明する形ではない。
      if (
        Number.isFinite(src) &&
        src > LOW_SIGNAL_SRC_DIFF_LINES &&
        growth >= APPROACH_GROWTH_FACTOR
      ) {
        approachSignal = {
          round,
          src0: prevSrc0,
          srcDiffLines: src,
          growth,
          nonConverged: roundCapStopped,
        };
      }
    }
  }

  // Bilingual rendering: when the plan (fetch-pr's report) says the PR
  // description contains Han characters, the posted body carries the complete
  // Chinese version collapsed under the English one — the shape this repo's
  // own PR descriptions use, decided by the plan the CLI wrote, never by the
  // caller. When the plan does not record the signal but still names the PR,
  // the switch recovers it from the live description (see `bilingualFromPlan`).
  // Fragments with no deterministic translation (model-written findings, caller
  // echoes, error interpolations) ride verbatim in both halves. The footer
  // stays outside the fold, once. A `zh === en` body has nothing translated, so
  // no empty fold is published.
  //
  // 日本語
  // 二言語の描画: 計画（fetch-pr のレポート）が PR の説明に漢字（Han）が含まれると言う場合、投稿本文は完全な中国語版を英語版の
  // 下に折りたたんで持つ — このリポジトリ自身の PR の説明が使う形で、呼び出し側ではなく CLI が書いた計画が決める。計画がその
  // 信号を記録していないが PR を名指している場合、スイッチは実際の説明からそれを復元する（`bilingualFromPlan` を参照）。
  // 決定的な翻訳の無い断片（モデルが書いた指摘、呼び出し側のエコー、エラーの埋め込み）は両方の半分にそのまま乗る。フッターは
  // 折りたたみの外に一度だけ置く。`zh === en` の本文は何も翻訳されていないので、空の折りたたみは公開しない。
  // 【補足】assemble は Bi（{en, zh}）の部品配列を連結して最終的な Markdown 本文にする関数。
  const bilingual = bilingualFromPlan(input.planPath, input.prBodyFetcher);
  const assemble = (parts: Bi[], sep: string): string => {
    const en = parts.map((p) => p.en).join(sep);
    if (en === '') return '';
    const zh = parts.map((p) => p.zh).join(sep);
    const text =
      bilingual && zh !== en
        ? `${en}${BILINGUAL_FOLD_OPEN}${zh}\n\n</details>`
        : en;
    return footer === '' ? text : `${text}\n\n${footer}`;
  };

  // What the body may occupy: GitHub's limit, less the room a ledger marker
  // takes when one rides (it is appended after this composes) and a margin
  // for the trim notice itself.
  //
  // 日本語
  // 本文が占めてよい量: GitHub の上限から、マーカーが付く場合にそれが取る領域（これが組み立てた後に付け足される）と、
  // 切り詰め通知自体のための余白を引いたもの。
  const bodyBudget =
    BODY_MAX_CHARS -
    BODY_SAFETY_MARGIN -
    (planNamesPr(input.planPath) ? MARKER_RESERVE : 0);

  /** What a rank drops, in the author's words — the note names it. （各段（rank）が落とすものを作者向けの言葉で — 通知がそれを名指す） */
  const RANK_NAMES: Record<number, { en: string; zh: string }> = {
    [-1]: { en: 'the mechanism-health note', zh: '机制健康说明' },
    0: {
      en: 'the persistently-critical convergence advisory',
      zh: 'persistently-critical 收敛建议',
    },
    1: { en: 'the deferred-findings list', zh: '延后发现清单' },
    1.5: {
      en: 'the carried-ledger dedup disclosure',
      zh: 'carried-ledger 去重披露',
    },
    2: {
      en: 'the not-reviewed and non-blocking disclosures',
      zh: '未审查范围与非阻断披露',
    },
    // Last, and see the block that carries it for why: it is the smallest
    // rank and the only one whose reader is the PR author alone.
    //
    // 日本語
    // 最後。理由はそれを運ぶブロックを参照: 最小の段であり、読み手が PR 作者だけである唯一の段だから。
    3: { en: 'the convergence observation', zh: '收敛情况观察' },
  };

  /**
   * The trim notice. It rides FIRST in the body, not last: the sentences it
   * corrects — "Partially reviewed — gaps disclosed", "They are listed
   * below", the deferral header — sit at the top, and a correction 60,000
   * characters below the claim it corrects is not a correction. It names
   * WHICH kinds went, so a reader can tell a trimmed disclosure from a
   * disclosure that never existed.
   *
   * 日本語
   * 切り詰め通知。本文の最後ではなく「最初」に置く: それが訂正する文 —「Partially reviewed — gaps disclosed」「They are listed
   * below」、先送りの見出し — は先頭にあり、訂正対象の主張から 6 万文字下にある訂正は訂正ではないからである。「どの」種類が
   * 落ちたかを名指すので、読み手は切り詰められた開示と、最初から存在しなかった開示を区別できる。
   */
  const trimNote = (ranks: number[], sections: number, cut: boolean): Bi => {
    const named = ranks.map((r) => RANK_NAMES[r]).filter(Boolean);
    const en = named.map((n) => n.en).join(' and ');
    const zh = named.map((n) => n.zh).join('与');
    // "Nothing blocking was trimmed" is true of the RANKS — all are
    // non-blocking by construction. It is not true of the tail cut below,
    // which can reach blocker text, so the claim is dropped exactly when a
    // cut happened and the truncation notice takes over the subject.
    //
    // 日本語
    // 「ブロックするものは何も切り詰められていない」は段（RANKS）については真 — すべて構造上ブロックしない。下の末尾の切断に
    // ついては真ではなく、そちらはブロッカーのテキストにも達しうるので、切断が起きたときはちょうどその主張を落とし、切断の
    // 通知がその主題を引き継ぐ。
    const safe = cut
      ? {
          en: '',
          zh: '',
        }
      : {
          en: ' Nothing blocking was trimmed.',
          zh: '被裁剪的均非阻断内容。',
        };
    // The artifact pointer is about the deferral list, so it rides only when
    // that list is what went. Every other trim rank can drop alone — trim
    // rank 2 does on any run with disclosures and no posture deferrals, trim
    // rank 0 on a fired zero-deferral round — and the unconditional pointer
    // then sent the author to read a list that does not exist.
    //
    // 日本語
    // 成果物への参照は先送り一覧についてのものなので、落ちたのがその一覧のときにだけ付ける。他の切り詰め段は単独で落ちうる —
    // 段 2 は開示があり姿勢による先送りが無いどの実行でも、段 0 は発火した先送りゼロのラウンドで — ので、無条件の参照は
    // 作者に存在しない一覧を読みに行かせていた。
    const artifact = ranks.includes(1)
      ? {
          en: `, and deferred findings in this run's findings artifact`,
          zh: '，延后发现另见本次运行的 findings 工件',
        }
      : { en: '', zh: '' };
    return {
      keep: 1,
      en: `⚠️ This body was trimmed to fit GitHub's ${BODY_MAX_CHARS}-character review limit: ${en} did not fit (${sections} section(s)). Sentences below that refer to them still hold — read them in the terminal report${artifact.en}.${safe.en}`,
      zh: `⚠️ 为适配 GitHub ${BODY_MAX_CHARS} 字符的评审正文上限，本正文已裁剪：${zh}未能放入（共 ${sections} 个段落）。下方引用它们的句子依然成立——请在终端报告中查看${artifact.zh}。${safe.zh}`,
    };
  };

  /**
   * The body, within budget, and what that cost — recorded on `bodyTrim` so
   * the verdict line can turn with it instead of describing a body that no
   * longer exists.
   *
   * A POST over GitHub's limit is rejected whole, so an over-long body must
   * degrade, and the ORDER of the degradation is the policy: the bilingual
   * fold yields FIRST (it is a translation of the English above it, so it
   * costs the author nothing the body does not still say), then parts by
   * ascending `trim` rank (the mechanism-health note, then the residual-risk
   * advisory, then the deferral display, then the carried-ledger dedup
   * disclosure, then the not-reviewed disclosures, then the convergence
   * observation), the blockers and the caps never, and
   * every drop is
   * disclosed with its count and its kind — a list silently shortened reads
   * as a list that was complete.
   *
   * The fold going first is what keeps the loss minimal: measured against a
   * bilingual body, a mild overflow spent the whole deferral list while
   * 24,000 characters of headroom sat behind a fold that says nothing new.
   *
   * 日本語
   * 予算内に収めた本文と、それにかかったコスト — `bodyTrim` に記録するので、判定行はもはや存在しない本文を説明するのではなく、
   * それに合わせて変われる。
   *
   * GitHub の上限を超える POST は丸ごと拒否されるので、長すぎる本文は劣化させなければならず、劣化の「順序」こそが方針である:
   * 二言語の折りたたみを「最初」に譲る（上の英語の翻訳なので、本文がまだ言っていないことを作者から何も奪わない）。次に `trim`
   * 段の昇順で部品を落とす（仕組みの健全性の注記、残留リスクの助言、先送りの表示、持ち回り台帳の重複排除の開示、未レビューの
   * 開示、収束の観察の順）。ブロッカーと上限は決して落とさず、落としたものはすべて件数と種類を開示する — 黙って短くされた
   * 一覧は、完全だった一覧に見えるからである。
   *
   * 折りたたみを最初に落とすことが損失を最小に保つ: 二言語の本文で測ると、軽いあふれで先送り一覧全体が失われる一方、
   * 何も新しいことを言わない折りたたみの後ろに 24,000 文字の余裕が眠っていた。
   */
  const bodyTrim = {
    sections: 0,
    deferralList: false,
    fold: false,
    truncated: false,
  };
  /**
   * Name what a trim dropped, and say where it can still be read.
   *
   * Every exit of `render` that dropped a rank owes this line — the
   * last-resort path drops ranks AND cuts, and a stderr record naming only
   * the cut leaves the kinds it dropped disclosed nowhere but the body.
   * Five of the six TRIM ranks keep a second durable copy, and the
   * ladder's order now follows that fact almost exactly: trim rank -1's
   * health note and trim rank 0's residual-risk advisory both ride the
   * composed result and print as `HEALTH:` and `RESIDUAL-RISK:`, trim rank
   * 1's deferrals are each a `D<round>-<n>` entry in the findings artifact,
   * trim rank 1.5's dedup disclosure keeps its whole content in the dedup
   * report on disk, and trim rank 3's observation rides the composed result
   * too (and prints as `CONVERGENCE:`) — it is last for the arithmetic its
   * own block explains, not for want of a copy. Trim rank 2 is the exception — a
   * trimmed disclosure section survives nowhere but the terminal summary,
   * so ask for it there rather than pointing at an artifact that does not
   * carry it.
   *
   * Which is why the tail clause keys on trim rank 2, the one rank with
   * nothing behind it. Keyed on the advisory instead it read "another copy
   * — the advisory also rides the composed JSON" over a combined drop that
   * took the disclosures with it, telling the operator the trimmed set was
   * backed up when the half of it that is NOT backed up was exactly the
   * half this sentence exists to rescue.
   *
   * 日本語
   * 切り詰めが何を落としたかを名指し、どこでまだ読めるかを言う。
   *
   * 段を落とした `render` のすべての出口はこの行を負う — 最終手段の経路は段を落とし「かつ」切断し、切断だけを名指す stderr の
   * 記録は、落とした種類を本文以外のどこにも開示しないまま残す。6 つの切り詰め段のうち 5 つは 2 つ目の永続的な写しを持ち、
   * 段の順序は今ではほぼ正確にその事実に従う: 段 -1 の健全性の注記と段 0 の残留リスクの助言はどちらも組み立てた結果に乗り
   * `HEALTH:` と `RESIDUAL-RISK:` として出力される。段 1 の先送りはそれぞれ findings 成果物中の `D<round>-<n>` エントリ、
   * 段 1.5 の重複排除の開示はディスク上の重複排除レポートに内容全体を保ち、段 3 の観察も組み立てた結果に乗る（`CONVERGENCE:`
   * として出力）— それが最後なのは自身のブロックが説明する計算のためで、写しが無いからではない。段 2 が例外 — 切り詰められた
   * 開示セクションは端末の要約以外のどこにも残らないので、それを運ばない成果物を指すのではなく、そこで繰り返すよう求める。
   *
   * だから末尾の節は、背後に何も無い唯一の段である段 2 をキーにする。代わりに助言をキーにしていたときは、開示も一緒に
   * 持っていった複合的な落としの上で「もう一つの写し — 助言は組み立てた JSON にも乗る」と書き、運用者に切り詰めた集合は
   * バックアップされていると伝えてしまった。バックアップされて「いない」半分こそ、この文が救うために存在する半分だったのに。
   */
  const noteTrimmedRanks = (droppedRanks: number[]): void => {
    if (droppedRanks.length === 0) return;
    remediation.push(
      `body budget: ${droppedRanks
        .map((r) => RANK_NAMES[r]?.en ?? `rank ${r}`)
        .join(' and ')} did not fit GitHub's ${BODY_MAX_CHARS}-character ` +
        `review limit and ${droppedRanks.length === 1 ? 'was' : 'were'} ` +
        `trimmed from the posted body — ` +
        (droppedRanks.includes(1)
          ? `the deferred findings are in the findings artifact; `
          : '') +
        `repeat the trimmed sections in your terminal summary` +
        (droppedRanks.includes(2)
          ? droppedRanks.length === 1
            ? `, which is their only other copy`
            : `, which is the only other copy of the disclosures among them`
          : // Deliberately unnamed here: the ONE place the artifact may be
            // named is the rank-1 clause above, which rides only when the
            // deferral list actually went. Naming it in this tail sent the
            // operator to a `D<round>-<n>` list that does not exist on a
            // rank-0-or-2-only drop — the same false record the clause
            // above was split out to refuse.
            //
            // 日本語
            // 意図的にここでは名指さない: 成果物を名指してよい「唯一の」場所は上の段 1 の節で、それは先送り一覧が実際に落ちたときにだけ
            // 付く。この末尾で名指すと、段 0 か 2 だけの落としで、存在しない `D<round>-<n>` 一覧へ運用者を向かわせてしまった — 上の節が
            // 拒否するために分離されたのと同じ誤った記録である。
            `, though every section that went also has a durable copy elsewhere`),
    );
  };
  const render = (parts: Bi[], sep: string): string => {
    const full = assemble(parts, sep);
    if (full === '' || full.length <= bodyBudget) return full;
    const footerTail = footer === '' ? '' : `\n\n${footer}`;
    /** The English-only body: no fold, so nothing here is duplicated. （英語だけの本文: 折りたたみが無いので、何も重複しない） */
    const enOnly = (ps: Bi[]): string =>
      `${ps.map((p) => p.en).join(sep)}${footerTail}`;
    // A monolingual body (attribution off, or a translation identical to its
    // English) has no fold to drop. Every rung below still measures the same
    // string — `enOnly` and `assemble` agree when there is no fold — but
    // nothing may CLAIM a translation was dropped, in the body or on stderr:
    // that is the false-record class this budget exists to refuse.
    //
    // 日本語
    // 単一言語の本文（帰属オフ、または翻訳が英語と同一）には落とす折りたたみが無い。下のすべての段は引き続き同じ文字列を測る
    // — 折りたたみが無ければ `enOnly` と `assemble` は一致する — が、本文でも stderr でも、翻訳を落としたと「主張」しては
    // ならない: それはこの予算が拒否するために存在する誤った記録の類である。
    const hadFold = full !== enOnly(parts);
    /**
     * What the body says about the fold it dropped — a notice at the TOP,
     * beside the trim notice and above the text it describes. Appended at
     * the bottom it was 64,000 characters below the body it qualifies, and
     * the skill's promise that every trim is disclosed at the top of the
     * body was false for this one.
     *
     * 日本語
     * 落とした折りたたみについて本文が言うこと — 先頭の、切り詰め通知の横で、それが説明するテキストの上に置く通知。末尾に
     * 付け足していたときは修飾する本文の 64,000 文字下にあり、「すべての切り詰めは本文の先頭で開示する」というスキルの約束が
     * これについては偽だった。
     */
    const foldNote = (sections: number, cut: boolean): Bi[] =>
      !hadFold
        ? []
        : [
            {
              keep: 1,
              en:
                `⚠️ The Chinese translation of this body was dropped to fit ` +
                `GitHub's ${BODY_MAX_CHARS}-character review limit; the ` +
                `English text below is ${
                  cut
                    ? 'truncated as well — see the notice above'
                    : `complete${
                        sections > 0
                          ? ' apart from the sections the notice below names'
                          : ''
                      }`
                }.`,
              // Never rendered — this notice exists only on paths that have
              // already dropped the fold — but a `Bi` without it is a lie
              // about the shape, and the next edit would find no zh to keep.
              //
              // 日本語
              // 決して描画されない — この通知は、すでに折りたたみを落とした経路にしか存在しない — が、それの無い `Bi` は形について嘘を
              // つくことになり、次の編集者は保持すべき zh を見つけられない。
              zh:
                `⚠️ 为适配 GitHub ${BODY_MAX_CHARS} 字符的评审正文上限，` +
                `本正文的中文翻译已被丢弃。`,
            },
          ];
    const noteFoldDropped = (sections: number, cut: boolean): void => {
      if (!hadFold) return;
      bodyTrim.fold = true;
      remediation.push(
        `body budget: the bilingual fold was dropped to fit GitHub's ` +
          `${BODY_MAX_CHARS}-character review limit — the English body is ` +
          (cut
            ? `truncated as well; read the complete text in the terminal report`
            : `complete${sections > 0 ? ' apart from the trimmed sections' : ''}`),
      );
    };

    // Rung 1 — the fold. It is a translation of text that survives above it,
    // so dropping it costs the author no content at all, where every rung
    // below costs a finding or a disclosure. With no fold, `foldOnly` IS the
    // body that just overflowed, so this rung cannot fire.
    //
    // 日本語
    // 段 1 — 折りたたみ。それは上に残るテキストの翻訳なので、落としても作者は内容を一切失わない。下のすべての段は指摘か開示を
    // 失う。折りたたみが無ければ `foldOnly` はちょうどあふれた本文そのものなので、この段は発火しえない。
    const foldOnly = enOnly([...foldNote(0, false), ...parts]);
    if (hadFold && foldOnly.length <= bodyBudget) {
      noteFoldDropped(0, false);
      return foldOnly;
    }

    // Rung 2 — disclosure sections, by ascending trim rank, measured on the
    // body that has already lost its fold.
    //
    // 日本語
    // 段 2 — 開示セクションを切り詰め段の昇順で落とす。すでに折りたたみを失った本文で測る。
    const ranks = [
      ...new Set(
        parts
          .map((p) => p.trim)
          .filter((rank): rank is number => rank !== undefined),
      ),
    ].sort((a, b) => a - b);
    let survivors = parts;
    const droppedRanks: number[] = [];
    // Sections, not ranks: one rank can carry four `Not reviewed:`
    // paragraphs, and a note reading "(2 section(s))" over five dropped
    // ones is the same miscount the deferral line was fixed for.
    //
    // 日本語
    // 段ではなくセクションを数える: 1 つの段が 4 つの `Not reviewed:` 段落を持ちうるので、5 つ落としたのに「(2 section(s))」と
    // 読める注記は、先送りの行が修正されたのと同じ数え間違いである。
    let droppedSections = 0;
    for (const rank of ranks) {
      const going = survivors.filter((p) => p.trim === rank).length;
      if (going === 0) continue;
      survivors = survivors.filter((p) => p.trim !== rank);
      droppedRanks.push(rank);
      droppedSections += going;
      const trimmed = enOnly([
        ...foldNote(droppedSections, false),
        trimNote(droppedRanks, droppedSections, false),
        ...survivors,
      ]);
      if (trimmed.length <= bodyBudget) {
        bodyTrim.sections = droppedSections;
        bodyTrim.deferralList = droppedRanks.includes(1);
        noteTrimmedRanks(droppedRanks);
        noteFoldDropped(droppedSections, false);
        return trimmed;
      }
    }
    bodyTrim.sections = droppedSections;
    bodyTrim.deferralList = droppedRanks.includes(1);
    // The fold is gone here too — this rung renders English only — but the
    // body it produces is CUT, so neither the notice nor the stderr line may
    // call the English text complete.
    //
    // 日本語
    // ここでも折りたたみは消えている — この段は英語だけを描画する — が、出来上がる本文は「切断」されているので、通知も stderr の
    // 行も英語のテキストを完全と呼んではならない。
    noteFoldDropped(droppedSections, true);
    // Rung 3 — a real cut. What remains is un-trimmable by policy: the
    // blockers, the undecided blockers, the sentences that qualify the
    // verdict. Order it by `keep` so the cut spends prose the author already
    // has before it spends this round's only-copy blockers.
    //
    // The truncation notice rides at the TOP, with the fold and trim
    // notices — not after the cut. That placement is what makes this rung
    // bounded: a notice BELOW the cut has to survive whatever markdown or
    // raw HTML the cut left open, and deciding that means modelling the
    // page the author will read. Three hand models were tried and each
    // shipped a new class of divergence (fence parity, container nesting,
    // then the HTML5 swallow states) — an unbounded surface, re-reported as
    // one finding across five review rounds. Above the cut nothing can
    // swallow it, and the only thing an open construct can still absorb is
    // the footer's attribution line, which says nothing the review needs.
    // The ledger marker is read from raw text and never rendered, so it is
    // unaffected either way.
    //
    // 日本語
    // 段 3 — 本当の切断。残ったものは方針上切り詰められない: ブロッカー、未判断のブロッカー、判定を修飾する文。`keep` で並べ、
    // 切断がこのラウンドの唯一の写しであるブロッカーを使う前に、作者がすでに持っている散文を使うようにする。
    //
    // 切断の通知は、切断の後ではなく、折りたたみと切り詰めの通知と一緒に「先頭」に置く。この配置がこの段を有界にしている:
    // 切断の「下」にある通知は、切断が開いたままにした Markdown や生 HTML が何であれ生き残らなければならず、それを判断するには
    // 作者が読むページをモデル化することになる。3 つの手作りモデルを試し、それぞれが新しい種類の食い違い（フェンスの偶奇、
    // コンテナの入れ子、そして HTML5 の飲み込み状態）を出荷した — 上限の無い面で、5 回のレビューラウンドにわたって 1 つの指摘
    // として再報告された。切断の上なら何もそれを飲み込めず、開いた構文がなお吸収できるのは、レビューに必要なことを何も言わない
    // フッターの帰属行だけである。台帳マーカーは生のテキストから読まれ描画されないので、どちらにせよ影響を受けない。
    const hardNote: Bi = {
      keep: 1,
      en:
        `⚠️ This review body was TRUNCATED to fit GitHub's ` +
        `${BODY_MAX_CHARS}-character review limit: the content that may not ` +
        `be trimmed does not fit the room this body has. Read the complete ` +
        `text in the terminal report and this run's findings artifact.`,
      // Never rendered — this rung composes English only. （決して描画されない — この段は英語だけを組み立てる）
      zh:
        `⚠️ 为适配 GitHub ${BODY_MAX_CHARS} 字符的评审正文上限，本正文已被截断。` +
        `完整内容见终端报告与本次运行的 findings 工件。`,
    };
    const head = [
      hardNote,
      ...foldNote(droppedSections, true),
      ...(droppedRanks.length > 0
        ? [trimNote(droppedRanks, droppedSections, true)]
        : []),
      ...survivors,
    ]
      .sort((a, b) => (a.keep ?? 3) - (b.keep ?? 3))
      .map((p) => p.en)
      .join(sep);
    // The tail is the footer, and it is a BOUNDED contributor: the footer
    // caps both its interpolations — `modelId` and the CLI version — at
    // `MODEL_ID_MAX_CHARS`, so this subtraction can never empty the cut.
    // It was unbounded once — caller text interpolated whole — and an
    // oversized name emptied the cut and posted tail-only, past the limit,
    // losing every blocker. The cap is where that is fixed;
    // repeating the defence here would be a branch for a state that can no
    // longer occur.
    //
    // 日本語
    // 末尾はフッターで、それは「有界な」寄与要素: フッターは埋め込む 2 つ — `modelId` と CLI のバージョン — の両方を
    // `MODEL_ID_MAX_CHARS` で抑えるので、この引き算で切断が空になることは決してない。以前は上限が無く — 呼び出し側のテキストを
    // 丸ごと埋め込んでいた — 大きすぎる名前が切断を空にし、末尾だけを上限を超えて投稿し、すべてのブロッカーを失った。それを直す
    // 場所は上限であり、ここで防御を繰り返すと、もはや起こりえない状態のための分岐になる。
    let cut = head.slice(0, Math.max(0, bodyBudget - footerTail.length));
    // A loop, not one pass: the cut can only orphan a HIGH surrogate (it
    // takes a prefix, so no low half is ever separated from a high that
    // precedes it in the same string), but text the model quoted may
    // already carry unpaired highs of its own — `…x\uD800\u{20000}` cut
    // inside the pair leaves `…x\uD800\uD800`, and removing one still
    // posts a lone half. Text with an unpaired LOW is left as the author
    // wrote it: that half was already unpaired before this budget touched
    // anything.
    //
    // 日本語
    // 1 回のパスではなくループ: 切断が孤立させうるのは「上位」サロゲートだけ（接頭辞を取るので、同じ文字列中で前にある上位から
    // 下位が切り離されることはない）だが、モデルが引用したテキスト自体がすでに対の無い上位を持っていることがある —
    // `…x\uD800\u{20000}` を対の中で切ると `…x\uD800\uD800` が残り、1 つ取り除いても孤立した半分が投稿されてしまう。対の無い
    // 「下位」を持つテキストは作者が書いたまま残す: その半分は、この予算が何かに触れる前からすでに対になっていなかったのだから。
    while (
      cut.length > 0 &&
      /[\uD800-\uDBFF]/.test(cut.charAt(cut.length - 1))
    ) {
      cut = cut.slice(0, -1);
    }

    bodyTrim.truncated = true;
    noteTrimmedRanks(droppedRanks);
    remediation.push(
      `body budget: read the complete blockers in the terminal report and the ` +
        `findings artifact — the un-trimmable content does not fit the room ` +
        `left by GitHub's ${BODY_MAX_CHARS}-character review limit, so the ` +
        `posted body is truncated`,
    );
    return `${cut}${footerTail}`;
  };

  // Clause 6 — scope nobody reviewed. Legal on COMMENT and (alongside body
  // Criticals) on REQUEST_CHANGES: the blocker must not squeeze out the
  // disclosure of what was never read.
  //
  // 日本語
  // 節 6 — 誰もレビューしなかった範囲。COMMENT と、（本文 Critical と並んで）REQUEST_CHANGES で許される: ブロッカーが、
  // 一度も読まれなかったものの開示を押し出してはならない。
  const notReviewedParts: Bi[] = [];
  if (missingReceipts.length > 0) {
    // One block for both channels, so an edit cannot touch the disclosure and
    // miss its repair (or vice versa) — the drift the rest of this file exists
    // to prevent.
    //
    // 日本語
    // 両方の経路について 1 つのブロックにすることで、編集が開示に触れて修復を見落とす（あるいはその逆）ことがないようにする —
    // このファイルの他の部分が防ぐために存在する「ずれ」。
    remediation.push(
      'chunks nobody read: build each with `"${QWEN_CODE_CLI:-qwen}" review ' +
        `agent-prompt --plan ${planRef} --chunk <id> [--rules <rules file>]\` — or ` +
        'the whole fan-out with `--roster` — and launch one agent per block, ' +
        'verbatim',
    );
    // Its own sentence, because its own cause. The clause below explains a gap
    // as a line too long to read, which is true of an *uncoverable* chunk and a
    // fabrication about one nobody receipted — the author would be told the diff
    // defeated the reader, when in fact no reader turned up.
    //
    // But a chunk whose disclosure entry already says WHY it went unread — its
    // launch never happened, or happened on a rewritten prompt — is one fact,
    // not two: "nobody read chunk 2" beside "chunk 2 — its prompt was built,
    // but no agent on record was launched with it" restates the consequence
    // next to its cause, and #7166's first post-grouping body carried
    // seventeen chunks twice exactly this way. The cap and the remediation
    // above keep the FULL list — only the posted sentence dedupes, and only
    // for subjects another sentence already explains.
    //
    // 日本語
    // 独自の原因があるので独自の文にする。下の節は欠落を長すぎて読めない行として説明するが、それは「カバーできない」チャンクには
    // 真でも、誰も受領記録を出していないチャンクについては作り話になる — 実際には読み手が現れなかったのに、差分が読み手を
    // 打ち負かしたと作者に伝えてしまう。
    //
    // だが、開示エントリがすでに「なぜ」読まれなかったか — 起動されなかった、あるいは書き換えられたプロンプトで起動された —
    // を言っているチャンクは、2 つではなく 1 つの事実である: 「誰もチャンク 2 を読まなかった」を「チャンク 2 — そのプロンプトは
    // 構築されたが、記録上それで起動されたエージェントは無い」の横に置くと、原因の隣で結果を言い直すことになり、#7166 の
    // グループ化後最初の投稿本文はまさにこの形で 17 チャンクを 2 回運んだ。上の上限と修復方法は「完全な」一覧を保つ — 重複を
    // 除くのは投稿される文だけで、それも別の文がすでに説明している対象についてだけ。
    const disclosedSubjects = new Set(coverageEntries.map((e) => e.subject));
    const unexplainedReceipts = missingReceipts.filter(
      (id) => !disclosedSubjects.has(`chunk ${id}`),
    );
    if (unexplainedReceipts.length > 0) {
      const gap = describeChunkGap(unexplainedReceipts, plannedChunks);
      const pron = gap.plural ? 'them' : 'it';
      notReviewedParts.push({
        en: `Not reviewed: ${gap.phrase} — no agent reported covering ${pron}; nobody read ${pron}.`,
        zh: `未审查：${gap.phraseZh}——没有 agent 报告覆盖过这部分，也没有人读过它。`,
      });
    }
  }
  // Unplanned declarations the caller relayed WITH the file they span. （呼び出し側が、またがるファイルと「一緒に」中継した計画外の宣言）
  const relayedInFull = new Set<number>();
  if (uncoverable.length > 0) {
    // The CLI's own entries are bare `chunk <id>` (pushed above, from the
    // report) and render through the same translation as every other chunk
    // gap; a caller's entry may already carry the file (`chunk 5
    // (src/big.min.js)`) and renders verbatim — its structure is not ours to
    // reparse.
    //
    // 日本語
    // CLI 自身のエントリは裸の `chunk <id>`（上でレポートから push したもの）で、他のすべてのチャンクの欠落と同じ変換を通して
    // 描画する。呼び出し側のエントリはすでにファイルを持っていることがあり（`chunk 5 (src/big.min.js)`）、そのまま描画する —
    // その構造をこちらが再解析すべきではない。
    const bareIds: number[] = [];
    const callerNamed: string[] = [];
    for (const e of uncoverable) {
      const m = /^chunk (\d+)$/.exec(e);
      // A bare id the plan does not carry can only be the caller's — the
      // report's own are planned by construction — and it renders as the
      // caller wrote it: counted as one of this diff's sections, it would
      // state a gap in a plan that has none there.
      //
      // 日本語
      // 計画が持たない裸の id は呼び出し側のものでしかありえない — レポート自身のものは構造上計画済み — ので、呼び出し側が
      // 書いたとおりに描画する: この差分のセクションの一つとして数えると、そこに欠落の無い計画で欠落を述べることになる。
      if (m && planCarries(Number(m[1]), plannedChunks)) {
        bareIds.push(Number(m[1]));
        continue;
      }
      // One fact, said once, when the caller relays a declaration the
      // coverage walk found itself — the same rule the planned ids get where
      // the walk's are merged in (`chunk 5` vs `chunk 5 (src/big.min.js)`).
      // A bare relay adds nothing to the walk's own sentence and is dropped;
      // a richer one names the file, so IT is kept and the walk's sentence
      // stands down for that id.
      //
      // 日本語
      // 呼び出し側が、カバレッジ巡回自身が見つけた宣言を中継した場合、一つの事実を一度だけ言う — 巡回のものがマージされる箇所で
      // 計画済みの id が受けるのと同じ規則（`chunk 5` 対 `chunk 5 (src/big.min.js)`）。裸の中継は巡回自身の文に何も足さないので
      // 落とす。より詳しいものはファイルを名指すので「それ」を残し、その id については巡回の文が引き下がる。
      const relayed = /^chunk (\d+)(?= \S|$)/.exec(e);
      if (relayed && unplannedDeclared.includes(Number(relayed[1]))) {
        if (m) continue;
        relayedInFull.add(Number(relayed[1]));
      }
      // A bare id the plan lacks used to collapse through the chunk
      // translation, which counted it once however often it was relayed;
      // rendered verbatim it is still said once. Every other entry is the
      // caller's prose and renders exactly as it always has.
      //
      // 日本語
      // 計画が持たない裸の id は以前はチャンクの変換を通して潰され、何度中継されても 1 回と数えられた。そのまま描画しても
      // やはり 1 回だけ言う。それ以外のエントリはすべて呼び出し側の散文で、これまでどおりそのまま描画する。
      if (m && callerNamed.includes(e)) continue;
      callerNamed.push(e);
    }
    const bareGap =
      bareIds.length > 0 ? describeChunkGap(bareIds, plannedChunks) : null;
    // Caller-named entries are prose the CLI does not control; comment
    // grammar goes inert like at every other verbatim exit.
    //
    // 日本語
    // 呼び出し側が名指したエントリは CLI が制御しない散文。他のそのまま出る出口と同様に、コメント構文を無効化する。
    const callerShown = callerNamed.map((entry) => stripCommentGrammar(entry));
    const shown = [...(bareGap ? [bareGap.phrase] : []), ...callerShown];
    const shownZh = [...(bareGap ? [bareGap.phraseZh] : []), ...callerShown];
    // Nothing left to name when every entry was the caller relaying what the
    // walk already disclosed: a sentence with no subject is not a disclosure.
    //
    // 日本語
    // すべてのエントリが、巡回がすでに開示したものを呼び出し側が中継したものだった場合、名指すものは何も残らない: 主語の無い文は開示ではない。
    if (shown.length > 0) {
      notReviewedParts.push({
        en: `Not reviewed: ${shown.join(', ')} — a line there exceeds the read limit.`,
        zh: `未审查：${shownZh.join('、')}——其中有一行超出单次读取上限。`,
      });
    }
  }
  const declaredUnsaid = new Set(
    unplannedDeclared.filter((id) => !relayedInFull.has(id)),
  );
  if (declaredUnsaid.size > 0) {
    // Said as what it is — a line, reported by an agent — and not through the
    // sentence above: "a line THERE" needs a section of this diff to point
    // at, and the plan has none for this id.
    //
    // 日本語
    // それが何であるか — エージェントが報告した 1 行 — として言い、上の文は通さない: 「そこにある行」はこの差分のセクションを
    // 指す必要があり、計画にはこの id のセクションが無いからである。
    const by = unplannedChunkAgents(declaredUnsaid.size);
    notReviewedParts.push({
      en: `Not reviewed: a line of the diff that no read can reach — reported by ${by.en}.`,
      zh: `未审查：diff 中有一行超出单次读取上限、任何读取都无法到达——由${by.zh} 报告。`,
    });
  }
  // One disclosure per subject, one sentence per cause — structurally, not by
  // reparsing prose. The first cut recovered a subject/reason boundary from
  // the rendered text (the last ` — ` segment), and a reason is free-form:
  // an invariant label carries a dash for its file, an error interpolation
  // can carry anything, and a boundary guessed wrong regroups the entries it
  // garbles. Coverage now hands the entries over as `{subject, reason}`
  // pairs; only the CALLER\'s entries are prose, and those are never parsed —
  // they are matched against known coverage subjects by prefix (exactly how
  // the chunk list above dedupes), and rendered verbatim when nothing
  // matches. A run that pasted the gate\'s own gap lines into its input
  // posted every disclosure twice — 22 clauses for 11 roles on a public PR
  // (#7188) — and the coverage-derived text wins the collision: it is the
  // evidence-bounded register this body is written in.
  //
  // 日本語
  // 対象ごとに開示は 1 つ、原因ごとに文は 1 つ — 散文を再解析するのではなく構造的に。最初の版は描画済みテキストから
  // subject/reason の境界（最後の ` — ` の区切り）を復元したが、理由は自由形式である: 不変条件のラベルはファイルのために
  // ダッシュを持ち、エラーの埋め込みは何でも持ちうるし、推測を誤った境界は、壊したエントリを組み替えてしまう。カバレッジは
  // 今ではエントリを `{subject, reason}` の組として渡す。散文なのは「呼び出し側」のエントリだけで、それらは決して解析せず、
  // 既知のカバレッジの subject と接頭辞で照合し（上のチャンク一覧の重複排除とまったく同じ方法）、何も一致しなければそのまま
  // 描画する。ゲート自身の欠落の行を入力に貼り付けた実行は、すべての開示を 2 回投稿した — 公開 PR で 11 役割について 22 節
  // （#7188）— そして衝突ではカバレッジ由来のテキストが勝つ: それこそこの本文が書かれる、証拠に裏付けられた語り口だからである。
  const covEntries = coverageEntries;
  const callerLeft: string[] = [];
  const seenCaller = new Set<string>();
  for (const d of unreviewed) {
    if (seenCaller.has(d)) continue; // a caller pasting itself twice （呼び出し側が同じものを 2 回貼り付けた場合）
    seenCaller.add(d);
    // The budget-stop entry never prefix-matches: its relays are already
    // deduped by the marker phrase above, and letting its `reverse audit`
    // subject claim the prefix swallowed unrelated reverse-audit scopes the
    // caller disclosed with their own reasons (a bare subject echo still
    // dedups).
    //
    // 日本語
    // 予算停止のエントリは決して接頭辞一致させない: その中継は上のマーカーの句ですでに重複排除されており、その `reverse audit`
    // という subject に接頭辞を主張させると、呼び出し側が自前の理由付きで開示した無関係なリバース監査の範囲を飲み込んで
    // しまった（subject だけのエコーは引き続き重複排除される）。
    const echoesCoverage = covEntries.some(
      (e) =>
        d === e.subject ||
        (e !== budgetEntry && d.startsWith(`${e.subject} — `)),
    );
    if (!echoesCoverage) callerLeft.push(d);
  }
  // Bare caller names share the whiffed-agent explanation; an entry that
  // brought its own reason (after an em-dash) is rendered verbatim, its own
  // line — unparsed, ungrouped, because its structure is not ours to guess.
  //
  // 日本語
  // 呼び出し側の裸の名前は「エージェントの空振り」の説明を共有する。自前の理由（em ダッシュの後）を持ってきたエントリは、
  // そのまま独立した行として描画する — 解析もグループ化もしない。その構造はこちらが推測すべきものではないからである。
  const whiffedDimensions = callerLeft.filter((d) => !d.includes(' — '));
  const explainedCaller = callerLeft.filter((d) => d.includes(' — '));
  if (whiffedDimensions.length > 0) {
    const whiffedShown = whiffedDimensions.map((d) => stripCommentGrammar(d));
    notReviewedParts.push({
      en: `Not reviewed: ${whiffedShown.join(', ')} — the agent returned no evidence of its walk twice.`,
      zh: `未审查：${whiffedShown.join('、')}——该 agent 连续两次未返回任何检查过程的证据。`,
    });
  }
  for (const d of explainedCaller) {
    // Caller prose, untranslatable by construction — quoted as-is in both
    // halves, its comment grammar inert. The Chinese label SAYS so: without
    // the parenthetical, the 中文说明 block presented an all-English sentence
    // as its translation (#10567's posted body), and the reader is left
    // wondering whether the translation machinery broke. The payload keeps
    // its own English full stop — closing an English sentence with "。" is
    // the other half of that mismatch.
    //
    // 日本語
    // 呼び出し側の散文で、構造上翻訳できない — 両方の半分にそのまま引用し、コメント構文は無効化する。
    // 中国語のラベルはその旨を「明示」する: 括弧書きが無いと、「中文说明」ブロックが全部英語の文をその訳として
    // 提示してしまい（#10567 の投稿本文）、読み手は翻訳の仕組みが壊れたのかと首をかしげることになる。
    // 中身は英語の文末のピリオドを保つ — 英語の文を「。」で閉じるのは、その不整合のもう半分だからである。
    const disclosed = stripCommentGrammar(d);
    notReviewedParts.push({
      en: `Not reviewed: ${disclosed}.`,
      zh: `未审查（原文为英文）：${disclosed}.`,
    });
  }
  // Budget-gap disclosures, one BOUNDED sentence for all of them. Four
  // review findings shaped this: each gap rides through `mdField` (inline
  // code neutralizes @-mentions, #123 cross-references, links and any
  // stray `</details>` an agent quoted — the first path by which raw
  // sub-agent prose could reach a public PR body); the line is capped like
  // its siblings (unbounded entries joined into one disclosure drown the
  // verdict they ride on — and ~50 uncapped agents would break GitHub's
  // 64 KB body limit and lose the whole POST); each gap carries its
  // agent's label so N agents stopping on the same trace stay tellable
  // apart; and a gap the caller already promoted into
  // `unreviewedDimensions` is dropped here — the capping relay owns it,
  // and the body must not say it twice in two registers. These are
  // "stopped at the budget", not "nobody looked": the phrasing must not
  // claim the stronger gap, and the entries do not join the capping lists.
  //
  // 日本語
  // 予算の欠落の開示を、すべてまとめて 1 つの「有界な」文にする。4 つのレビュー指摘がこれを形作った: 各欠落は `mdField` を
  // 通る（インラインコードは @メンション、#123 の相互参照、リンク、エージェントが引用した迷子の `</details>` を無害化する —
  // サブエージェントの生の散文が公開 PR 本文に届く最初の経路だった）。行は兄弟と同様に上限で抑える（一つの開示に連結された
  // 上限の無いエントリは、それが乗る判定を埋もれさせる — そして上限の無いエージェント約 50 個は GitHub の 64 KB の本文上限を
  // 破って POST 全体を失う）。各欠落はそのエージェントのラベルを持つので、同じトレースで止まった N 個のエージェントを区別
  // できる。そして呼び出し側がすでに `unreviewedDimensions` に昇格させた欠落はここで落とす — 上限を課す中継がそれを所有し、
  // 本文が 2 つの語り口で 2 回言ってはならない。これらは「予算で止まった」であって「誰も見なかった」ではない: 言い回しが
  // より強い欠落を主張してはならず、エントリは上限を課す一覧には加わらない。
  const budgetGapItems: Array<{ agent: string; gap: string }> = [];
  for (const g of budgetGapNotes) {
    for (const gap of g.gaps) budgetGapItems.push({ agent: g.agent, gap });
  }
  const keptBudgetGaps = budgetGapItems.filter(
    (it) => !unreviewed.some((d) => d.includes(it.gap)),
  );
  if (keptBudgetGaps.length > 0) {
    const shown = keptBudgetGaps.slice(0, MAX_BUDGET_GAP_LINES);
    const more = keptBudgetGaps.length - shown.length;
    const enList =
      shown
        .map(
          (it) =>
            `${publicAgentSubject(it.agent) ?? it.agent}: ${mdField(it.gap)}`,
        )
        .join('; ') + (more > 0 ? `, and ${more} more` : '');
    const zhList =
      shown
        .map(
          (it) =>
            `${publicAgentSubject(it.agent) ?? it.agent}：${mdField(it.gap)}`,
        )
        .join('；') + (more > 0 ? `，另有 ${more} 条` : '');
    notReviewedParts.push({
      en: `Not explored to full depth (tool budget reached): ${enList}.`,
      zh: `未探索到全部深度（达到工具调用预算）：${zhList}。`,
    });
  }
  // Same cause, one sentence: forty-three chunks launched with rewritten
  // prompts are one failure with forty-three subjects, not forty-three
  // paragraphs — a posted body on #7166 was ninety-nine clauses over four
  // causes, the six real findings buried beneath. Grouped by the reason
  // STRING, so a reason embedding per-subject detail (an unread brief\'s own
  // path) differs per entry and keeps its own line. One subject that appears
  // under two causes keeps the FIRST — the categories push in precision
  // order, and a chunk flagged `rewritten` is also, to the roster, a
  // requirement with no verbatim launch; repeating it under the later, vaguer
  // cause would tell the author "no agent was launched" about an agent that
  // demonstrably ran.
  //
  // 日本語
  // 同じ原因は 1 つの文に: 書き換えられたプロンプトで起動された 43 チャンクは、43 段落ではなく、対象が 43 ある 1 つの失敗で
  // ある — #7166 の投稿本文は 4 つの原因について 99 節あり、本物の指摘 6 件がその下に埋もれた。理由の「文字列」でグループ化
  // するので、対象ごとの詳細を埋め込んだ理由（未読ブリーフ自身のパス）はエントリごとに異なり、独立した行を保つ。2 つの原因の
  // 下に現れる 1 つの対象は「最初」のものを保つ — カテゴリは精度の順に push され、`rewritten` と印付けされたチャンクは
  // ロスターにとっては「そのままの起動が無い要件」でもある。後の曖昧な原因の下で繰り返すと、実行したことが示せる
  // エージェントについて「エージェントが起動されなかった」と作者に伝えてしまう。
  const seenSubjects = new Set<string>();
  const byReason = new Map<
    string,
    Array<{ subject: string; publicSubject?: string; subjectZh?: string }>
  >();
  const reasonZhOf = new Map<string, string>();
  for (const e of covEntries) {
    // One line per subject — except that the budget / round-cap entry does
    // not claim its subject: it says how the audit loop ENDED (stopped by
    // the budget, capped without converging), and a Step 5 delivery gap
    // under the same subject says what did or did not run before it — "no
    // auditor was launched with a prompt this skill builds" beside "did not
    // converge within the round cap" are two facts, not a duplicate, and
    // dropping the second would let the first imply rounds that never ran.
    //
    // 日本語
    // 対象ごとに 1 行 — ただし予算/ラウンド上限のエントリはその対象を主張しない: それは監査ループがどう「終わった」か
    // （予算で止まった、収束せずに上限に達した）を言い、同じ対象の下の Step 5 の成果物の欠落はその前に何が走ったか・走らな
    // かったかを言う —「このスキルが構築したプロンプトで起動された監査者は無い」と「ラウンド上限内で収束しなかった」は
    // 重複ではなく 2 つの事実で、2 つ目を落とすと 1 つ目が実行されなかったラウンドを含意してしまう。
    if (e !== budgetEntry) {
      if (seenSubjects.has(e.subject)) continue;
      seenSubjects.add(e.subject);
    }
    // Keyed on the reason the body will PRINT — public over internal. Two
    // unread briefs differ internally only by their brief paths; grouped on
    // those, the path-free public sentence would render once per role, which
    // is the per-subject repetition this map exists to kill.
    //
    // 日本語
    // 本文が「出力する」理由 — 内部用より公開用 — をキーにする。2 つの未読ブリーフは内部的にはブリーフのパスだけが異なり、
    // それでグループ化すると、パスを含まない公開用の文が役割ごとに描画されてしまう。それこそこのマップが消すために存在する、
    // 対象ごとの繰り返しである。
    const key = e.publicReason ?? e.reason;
    const group = byReason.get(key) ?? [];
    group.push({
      subject: e.subject,
      publicSubject: e.publicSubject,
      subjectZh: e.subjectZh,
    });
    byReason.set(key, group);
    // One printed reason, one translation: entries sharing the printed
    // English reason share the Chinese one by construction (both derive from
    // the same source string). Entries with none fall back to the English.
    //
    // 日本語
    // 出力する理由 1 つに翻訳 1 つ: 出力される英語の理由を共有するエントリは、構造上中国語のものも共有する（どちらも同じ元の
    // 文字列から導出される）。翻訳を持たないエントリは英語にフォールバックする。
    if (e.reasonZh !== undefined && !reasonZhOf.has(key)) {
      reasonZhOf.set(key, e.reasonZh);
    }
  }
  for (const [reason, entries] of byReason) {
    // Chunk subjects leave in the author's units, not the run's. `chunk 28`
    // is bookkeeping — the id selects a rebuild command on stderr, and
    // nothing on the PR page maps it to code. #7268's posted body enumerated
    // all 49 of them, unsorted, across two of these sentences; the author's
    // units are their files and, at the limit, the diff itself, which is what
    // `describeChunkGap` renders. Role subjects ride their `publicSubject`
    // (`Brief.publicLabel`) — the codename stays on stderr, where it is the
    // selector — and the partition below keys on the INTERNAL subject, so a
    // public phrase can never shadow a chunk id out of the chunk collapse.
    //
    // 日本語
    // チャンクの対象は、実行の単位ではなく作者の単位で外に出す。`chunk 28` は帳簿 — id は stderr 上の再構築コマンドを選ぶもので、
    // PR ページ上の何もそれをコードに対応付けない。#7268 の投稿本文は 49 個すべてを、並べ替えもせず、この文 2 つにわたって
    // 列挙した。作者の単位はファイルであり、極限では差分そのもので、それを描画するのが `describeChunkGap`。役割の対象は
    // `publicSubject`（`Brief.publicLabel`）に乗る — コードネームはセレクタとして意味のある stderr に残る — そして下の分割は
    // 「内部」の subject をキーにするので、公開用の句がチャンクの潰しからチャンク id を覆い隠すことはない。
    const chunkIds: number[] = [];
    const unplannedIds = new Set<number>();
    const named = new Map<string, { zh: string; count: number }>();
    for (const e of entries) {
      const m = /^chunk (\d+)$/.exec(e.subject);
      if (m && !planCarries(Number(m[1]), plannedChunks)) {
        // The id came out of a launch prompt's text, and this plan has no
        // such chunk — a record from another chunking of the diff. Collapsed
        // with the rest it was counted against THIS plan: a two-chunk plan
        // read in full told the author that "1 of the diff's 2 sections"
        // went unreviewed. It is an agent, not a section, and is named as
        // one — in every arm, since they all arrive here as `chunk <id>`.
        //
        // 日本語
        // id は起動プロンプトのテキストから来たもので、この計画にはそのようなチャンクが無い — 差分の別のチャンク分けの記録である。
        // 他と一緒に潰すと「この」計画に対して数えられた: 全部読まれた 2 チャンクの計画で、作者に「差分の 2 セクションのうち 1 つ」が
        // 未レビューだと伝えてしまった。それはセクションではなくエージェントであり、そのように名指す — すべての分岐で。どれも
        // `chunk <id>` としてここに届くからである。
        unplannedIds.add(Number(m[1]));
      } else if (m) chunkIds.push(Number(m[1]));
      else {
        const subject = e.publicSubject ?? e.subject;
        const existing = named.get(subject);
        if (existing) existing.count++;
        else
          named.set(subject, {
            zh: e.subjectZh ?? subject,
            count: 1,
          });
      }
    }
    const unplanned =
      unplannedIds.size > 0 ? unplannedChunkAgents(unplannedIds.size) : null;
    const gap =
      chunkIds.length > 0 ? describeChunkGap(chunkIds, plannedChunks) : null;
    const shown = [
      ...(gap ? [gap.phrase] : []),
      ...(unplanned ? [unplanned.en] : []),
      ...[...named].map(([subject, { count }]) =>
        count > 1 ? `${subject} (×${count})` : subject,
      ),
    ].map((part) => stripCommentGrammar(part));
    const shownZh = [
      ...(gap ? [gap.phraseZh] : []),
      ...(unplanned ? [unplanned.zh] : []),
      ...[...named.values()].map(({ zh, count }) =>
        count > 1 ? `${zh}（×${count}）` : zh,
      ),
    ].map((part) => stripCommentGrammar(part));
    const reasonZh = reasonZhOf.get(reason) ?? reason;
    notReviewedParts.push({
      en: reason
        ? `Not reviewed: ${shown.join(', ')} — ${stripCommentGrammar(reason)}.`
        : `Not reviewed: ${shown.join(', ')}.`,
      zh: reason
        ? `未审查：${shownZh.join('、')}——${stripCommentGrammar(reasonZh)}。`
        : `未审查：${shownZh.join('、')}。`,
    });
  }

  // Clause 5 — blockers the review could neither confirm nor clear. They
  // survive every event shape: erasing one is how a review approves the
  // very thing it is asking about.
  //
  // 日本語
  // 節 5 — レビューが確認も解消もできなかったブロッカー。どのイベントの形でも生き残る: 一つを消すことこそ、レビューが自分で
  // 問うているものそのものを承認してしまう経路だからである。
  const pr = prIdentityFromPlan(input.planPath);
  const cannotTellBlock: Bi[] =
    cannotTell.length === 0
      ? []
      : [
          // Deliberately untagged, so `keep` defaults to 3 and the
          // last-resort cut spends it first. That 3 is the CUT's axis, not a
          // `trim` rank — the two share the number and mean opposite things:
          // `trim: 3` is the LAST rank the ladder sheds, while `keep: 3` is
          // the FIRST thing the cut below the ladder spends.
          // These entries are open blockers the review could not
          // clear — and every one of them was DELIVERED to the author in
          // the round that raised it, where this round's body Criticals are
          // the only copy that exists. So when the cut has to choose, it
          // spends the copy the author can still scroll up to.
          //
          // Tagging it `keep: 2` (tied with the body Criticals, and earlier
          // in the parts array, so the stable sort protected it) inverted
          // that and made this round's blockers the first thing spent. What
          // was wrong in the shape that prompted the tag was the trim
          // notice claiming "Nothing blocking was trimmed" over a cut —
          // fixed where the claim is made, not by reordering the loss.
          //
          // 日本語
          // 意図的にタグを付けないので `keep` は既定の 3 になり、最終手段の切断はこれを最初に使う。その 3 は「切断」の軸であって
          // `trim` 段ではない — 2 つは数字を共有するが意味は正反対: `trim: 3` は段階処理が「最後」に落とす段、`keep: 3` は段階処理の
          // 下の切断が「最初」に使うもの。
          // これらのエントリは、レビューが解消できなかった未解決のブロッカー — そしてどれもそれを挙げたラウンドで作者に「届けられて」
          // いる。一方、このラウンドの本文 Critical は存在する唯一の写しである。だから切断が選ばなければならないときは、作者がまだ
          // スクロールして戻れる写しの方を使う。
          //
          // `keep: 2`（本文 Critical と同順位で、parts 配列内で先にあるので安定ソートがそれを守る）とタグ付けすると、それが逆転し、
          // このラウンドのブロッカーが最初に使われるものになった。そのタグを促した形で誤っていたのは、切断の上で「ブロックするものは
          // 何も切り詰められていない」と主張する切り詰め通知の方だった — 損失の順序を入れ替えるのではなく、主張する箇所で直した。
          formatCannotTell(cannotTell, pr, attribution),
        ];

  // Model-written blockers: quoted as-is in both halves. The marker is the
  // attributed template's severity signal; an unattributed post quotes the
  // blocker through the full fixpoint sanitation — no prefix, no forged
  // footer in any position (the body carries no canonical footer here, so
  // a surviving forged one would be the post's only attribution). "As-is"
  // stops at comment grammar either way: a literal `<!-- qwen-review-… -->`
  // in blocker prose would forge a second marker in the channel the
  // pipeline's own readers scan raw — and it goes inert BEFORE the
  // sanitation, then again after anything the sanitation spliced back
  // together, until neither has work left (`quotedProse`).
  //
  // 日本語
  // モデルが書いたブロッカー: 両方の半分にそのまま引用する。マーカーは帰属ありのテンプレートでの重大度の信号。帰属なしの投稿は
  // 不動点まで繰り返す無害化全体を通してブロッカーを引用する — 接頭辞も、どの位置の偽造フッターも残さない（ここでは本文は
  // 正規フッターを持たないので、残った偽造フッターが投稿の唯一の帰属になってしまう）。「そのまま」はどちらにせよコメント構文
  // で止まる: ブロッカーの散文中の文字どおりの `<!-- qwen-review-… -->` は、パイプライン自身の読み手が生のまま走査する経路に
  // 2 つ目のマーカーを偽造してしまう — そしてそれは無害化の「前に」無効化され、無害化が継ぎ合わせたものの後にも再び無効化
  // され、どちらにもやることが無くなるまで続く（`quotedProse`）。
  const bodyCriticalBlock: Bi[] = bodyCriticals
    .map((l) => {
      // …and stops at raw HTML openers too: an entry is a top-level
      // PARAGRAPH, so one unbalanced `<details>` in blocker prose — an
      // ordinary sentence naming a tag without backticks — left the
      // element open over every later paragraph and folded the remaining
      // blockers, the disclosures and the footer into a collapsed
      // triangle. Per entry is the right unit: a code span cannot cross
      // the blank line between two entries, so the spans this computes
      // are the spans that render (#9940 review, round 30).
      //
      // Every other channel that carries model prose is escaped the same
      // way, at its own render unit: `formatCannotTell`'s list lines, the
      // duplicate-drop list, and the `Not reviewed:` disclosure
      // paragraphs. A list item bounds a `<details>` at its `</li>` but
      // NOT a RAWTEXT element (`<textarea>`, `<style>`, `<script>`),
      // whose content model runs to a matching close tag that never
      // comes — measured swallowing the footer from all three channels
      // (#9940 review, round 30 reverse audit).
      //
      // 日本語
      // …そして生の HTML の開始でも止まる: エントリは最上位の「段落」なので、ブロッカーの散文中の対にならない `<details>` 1 つ
      // — バッククォート無しでタグを名指す普通の文 — が、後続のすべての段落の上で要素を開いたままにし、残りのブロッカー・開示・
      // フッターを折りたたまれた三角形の中に畳み込んでしまった。エントリごとが正しい単位: コードスパンは 2 つのエントリの間の
      // 空行をまたげないので、これが計算するスパンは描画されるスパンである（#9940 のレビュー、ラウンド 30）。
      //
      // モデルの散文を運ぶ他のすべての経路も、それぞれの描画単位で同じようにエスケープされる: `formatCannotTell` のリスト行、
      // 重複除外の一覧、`Not reviewed:` の開示段落。リスト項目は `<details>` をその `</li>` で区切るが、RAWTEXT 要素
      // （`<textarea>`、`<style>`、`<script>`）は区切ら「ない」。その内容モデルは決して来ない対応する閉じタグまで続く — 3 つの
      // 経路すべてでフッターを飲み込むことが測定された（#9940 のレビュー、ラウンド 30 のリバース監査）。
      const quoted = escapeTagOpeners(quotedProse(l, attribution));
      return attribution ? withMarker(quoted) : quoted;
    })
    .map((l) => ({ keep: 2, en: l, zh: l }));

  // Confirmed-but-duplicate Suggestions — dropped from the payload by the
  // overlap rules (already on the PR), NOT by anchor failure. The verdict
  // counted them in `s`, so the body owes the author a truthful account of
  // where they went: reusing the discarded sentence's "could not be anchored"
  // claim posts a fact the resolver's output contradicts (#9204 —
  // resolve-anchors returned exact matches, the drop reason was duplication,
  // the posted body said anchoring failed). Its own paragraph: entries are a
  // list, not verdict prose. Rendered on every event — `s` counts them even
  // when `c` forces REQUEST_CHANGES.
  // Bounded like the deferral channel — same 65,536-char body limit, same
  // all-or-nothing post: entries are model-written with no upstream cap, so
  // one oversized entry here would lose the round's Criticals over this
  // disclosure paragraph. The count sentence keeps naming the total; an
  // overflow item names what the cap cut.
  //
  // 日本語
  // 確認済みだが重複の Suggestion — アンカー失敗ではなく、重なりの規則（すでに PR 上にある）によってペイロードから落とした
  // もの。判定はそれらを `s` に数えたので、本文は作者に、それらがどこへ行ったかを正直に説明する義務がある: 破棄の文の
  // 「アンカーできなかった」という主張を流用すると、解決処理の出力と矛盾する事実を投稿してしまう（#9204 — resolve-anchors は
  // 完全一致を返し、落とした理由は重複で、投稿本文はアンカーに失敗したと言っていた）。独自の段落にする: エントリは判定の
  // 散文ではなく一覧だから。どのイベントでも描画する — `c` が REQUEST_CHANGES を強制するときも `s` はそれらを数える。
  // 先送り経路と同様に上限で抑える — 同じ 65,536 文字の本文上限、同じ全部か無しかの投稿: エントリはモデルが書き上流に上限が
  // 無いので、ここで大きすぎるエントリが 1 つあると、この開示段落のせいでラウンドの Critical を失ってしまう。件数の文は
  // 引き続き総数を名指し、あふれ項目が上限で切ったものを名指す。
  const duplicatesShown = suggestionsDroppedAsDuplicates
    .slice(0, MAX_DEFERRED_SUGGESTION_LINES)
    .map((entry) =>
      // After the wrap, not before: `escapeTagOpeners` reads code spans,
      // so a line `boundDeferredLine` already wrapped keeps its `<`
      // literal while an unwrapped one goes inert. A RAWTEXT opener here
      // is not bounded by its `</li>` — it swallows the footer (#9940
      // review, round 30 reverse audit).
      //
      // 日本語
      // 包んだ「後」で、前ではなく: `escapeTagOpeners` はコードスパンを読むので、`boundDeferredLine` がすでに包んだ行は `<` を
      // 文字どおりに保ち、包まれていない行は無効化される。ここでの RAWTEXT の開始は `</li>` で区切られない — フッターを飲み込む
      // （#9940 のレビュー、ラウンド 30 のリバース監査）。
      escapeTagOpeners(asListLine(boundDeferredLine(entry), pr)),
    );
  const duplicatesMore =
    suggestionsDroppedAsDuplicates.length - duplicatesShown.length;
  const duplicatesBlock: Bi[] =
    suggestionsDroppedAsDuplicates.length === 0
      ? []
      : [
          {
            en:
              `${suggestionsDroppedAsDuplicates.length} Suggestion-level ` +
              `finding(s) this review confirmed are already reported on this PR ` +
              `and are not repeated:\n\n` +
              duplicatesShown.map((line) => `- ${line}`).join('\n') +
              (duplicatesMore > 0
                ? `\n- …and ${duplicatesMore} more (see the run report)`
                : ''),
            zh:
              `本轮确认的 ${suggestionsDroppedAsDuplicates.length} 条建议级发现已在 PR ` +
              `上报告过，不再重复发布（列表见上方英文部分）。`,
          },
        ];

  const MAX_DEDUP_IDS_SHOWN = 12;
  const dedupIdsShown = ledgerDedup.ids
    .slice(0, MAX_DEDUP_IDS_SHOWN)
    .map(({ id, n }) => (n > 1 ? `${id} ×${n}` : id));
  const dedupIdsMore = ledgerDedup.ids.length - dedupIdsShown.length;
  const dedupIdList =
    dedupIdsShown.length === 0
      ? ''
      : dedupIdsShown.join(', ') +
        (dedupIdsMore > 0 ? `, +${dedupIdsMore} more` : '');
  const ledgerDedupBlock: Bi[] =
    ledgerDedup.droppedCount === 0
      ? []
      : [
          {
            // Its OWN rank, between the deferral list and the disclosures —
            // see the ladder comment where the ranks are named. Sharing rank
            // 1 keyed every notice surface (the rank's name, the artifact
            // pointer, `bodyTrim.deferralList`) on the deferral list over a
            // round whose only trim was this block.
            //
            // 日本語
            // 独自の段で、先送り一覧と開示の間 — 段に名前を付けている段階処理のコメントを参照。段 1 を共有していたときは、すべての通知面
            // （段の名前、成果物への参照、`bodyTrim.deferralList`）が、切り詰めがこのブロックだけだったラウンドで先送り一覧をキーにしてしまった。
            trim: 1.5,
            en:
              `${ledgerDedup.droppedCount} candidate finding(s) this round's ` +
              `reviewers re-derived matched entries already carried on this PR ` +
              `and were set aside before verification` +
              (dedupIdList ? ` (${dedupIdList})` : '') +
              ` — a matched posted finding is ruled in the previous-round ` +
              `status as always, and a matched deferral stays on the standing ` +
              `deferral record.`,
            zh:
              `本轮评审重新推导出的 ${ledgerDedup.droppedCount} 条候选发现与本 PR ` +
              `已携带的条目匹配，已在验证前搁置` +
              (dedupIdList ? `（${dedupIdList}）` : '') +
              `——被匹配的已发布条目照常在上一轮状态区裁定，被匹配的延后条目仍保留在延后清单记录中。`,
          },
        ];

  const contextUnavailableClause: Bi = {
    keep: 1,
    en: 'Reviewed diff-only — the PR’s existing discussion could not be fetched, so this is not an approval and not a no-blockers claim.',
    zh: '仅审查了 diff——无法获取 PR 已有的讨论，因此这不构成批准，也不构成"无阻断问题"的结论。',
  };

  const disclosedChunkIds = new Set<number>();
  for (const e of coverageEntries) {
    const m = /^chunk (\d+)$/.exec(e.subject);
    if (m) disclosedChunkIds.add(Number(m[1]));
  }
  const nothingCertified =
    coverageEntries.some((e) => e.subject === 'coverage') ||
    (plannedChunks.length > 0 &&
      coveredChunks.every((id) => disclosedChunkIds.has(id)));
  const hasCoverageGaps =
    unreviewed.length + coverageEntries.length > 0 ||
    missingReceipts.length > 0 ||
    uncoverable.length > 0 ||
    unplannedDeclared.length > 0;
  const coverageOpener: Bi | undefined = nothingCertified
    ? {
        keep: 1,
        en: '⚠️ This run could not certify that any of this diff was reviewed.',
        zh: '⚠️ 本次运行无法证明这个 diff 的任何部分经过了审查。',
      }
    : hasCoverageGaps
      ? {
          keep: 1,
          en: 'Partially reviewed — gaps disclosed.',
          zh: '仅完成部分审查，审查缺口已披露。',
        }
      : undefined;

  // The round-kind disclosure, on its own line — never inside the lint
  // gate's "Not fully linted" wrapper: a decided-stop re-rule is not a tool
  // limitation, and a reader handed "Not fully linted: Decided-stop re-rule …"
  // reads the round kind as a linting gap. Rendered on the two events a
  // granted stop can produce (REQUEST_CHANGES and COMMENT; APPROVE is
  // demoted before the body composes).
  //
  // 日本語
  // ラウンドの種類の開示を独立した行に — lint ゲートの「Not fully linted」の包みの中には決して入れない: 決定済み停止の再裁定は
  // ツールの制限ではなく、「Not fully linted: Decided-stop re-rule …」を渡された読み手はラウンドの種類を lint の欠落と読んで
  // しまう。付与された停止が生みうる 2 つのイベント（REQUEST_CHANGES と COMMENT。APPROVE は本文の組み立て前に格下げされる）で描画する。
  const stopRoundBlock: Bi[] = stopReRuleGranted
    ? [
        {
          trim: 2,
          en:
            'Decided-stop re-rule: the verdict below is the re-rule of the ' +
            "cache ledger's open Criticals against the current tree — no " +
            'review agents ran this round.',
          zh:
            '决定性停止重裁：以下裁决是对 cache 台账中 open Critical 在当前' +
            '树上的重裁——本轮没有任何评审 agent 运行。',
        },
      ]
    : [];

  // A deferred checker portion (actionlint's embedded shell): disclosed on EVERY
  // verdict — including Approve — so the reader knows a workflow's shell was not
  // linted, but it does not cap the verdict (it is a tool limitation, not a
  // finding or an unrun-checker gap). This is the "disclosed but not capping"
  // half. "Not FULLY linted": the workflow-level checks now run and gate, so the
  // file named here was partially linted — the deferral is its shell portion.
  //
  // 日本語
  // 先送りされたチェッカーの部分（actionlint に埋め込まれたシェル）: Approve を含む「すべての」判定で開示し、読み手がワークフローの
  // シェルが lint されなかったことを分かるようにするが、判定に上限は課さない（ツールの制限であって、指摘でも未実行チェッカーの
  // 欠落でもない）。これが「開示するが上限は課さない」半分。「Not FULLY linted」: ワークフローレベルのチェックは今は実行され
  // ゲートするので、ここで名指すファイルは部分的に lint されている — 先送りはそのシェルの部分である。
  const deferredBlock: Bi[] = gateDisclosed.length
    ? [
        {
          trim: 2,
          en: `Not fully linted (tool limitation, not a blocker): ${gateDisclosed.map((g) => g.en).join('; ')}.`,
          zh: `未完整检查（工具限制，非阻断）：${gateDisclosed.map((g) => g.zh).join('；')}。`,
        },
      ]
    : [];

  // The Test Plan's own claims, ruled against the reviewed tree. Rendered on
  // every verdict — including Approve, which is where most of them land — and
  // worded so the author can see it is about the description, not the code.
  //
  // 日本語
  // Test Plan 自身の主張を、レビューしたツリーに対して裁定したもの。すべての判定 — その大半が行き着く Approve を含む — で描画し、
  // 作者がそれがコードではなく説明についてのものだと分かるように言い回す。
  const testPlanBlock: Bi[] = testPlanNotes.length
    ? [
        {
          trim: 2,
          en: `Test Plan (not a blocker): ${testPlanNotes.join('; ')}.`,
          zh: `Test Plan（非阻断）：${testPlanNotes.join('; ')}。`,
        },
      ]
    : [];

  // The findings file's own evidence that the loop ended with verification
  // outstanding — rendered on every event the cap binds, RC included (a
  // deterministic blocker beside a tagged entry keeps its Request changes
  // but not the silence about the tag).
  //
  // 日本語
  // ループが検証を残したまま終わったという、指摘ファイル自身の証拠 — 上限が拘束するすべてのイベント、RC を含めて描画する
  // （タグ付きエントリの横の決定的なブロッカーは Request changes を保つが、タグについての沈黙は保たない）。
  const unverifiedTagsBlock: Bi[] = !findingsUnverifiedAtCompose
    ? []
    : findingsFileUnreadable
      ? [
          {
            keep: 1,
            en: '⚠️ The reverse-audit findings file could not be read at compose time, so this run cannot show its findings were verified.',
            zh: '⚠️ 组合评审时无法读取反向审计发现文件，本次运行无法证明其发现已经过验证。',
          },
        ]
      : [
          {
            keep: 1,
            en: `⚠️ ${unverifiedTagCount} finding(s) still carried the \`— [unverified]\` tag when the loop ended — the verifier never ruled on them, and they are not confirmed.`,
            zh: `⚠️ 循环结束时仍有 ${unverifiedTagCount} 条发现带着 \`— [unverified]\` 标记——验证者从未对它们作出裁决，它们不算已确认。`,
          },
        ];

  const repositoryContextBlock: Bi[] = repositoryContextNotes.length
    ? [
        {
          trim: 2,
          en: `Repository proof boundary (not a blocker): ${repositoryContextNotes.join('; ')}.`,
          zh: `仓库验证边界（非阻断）：${repositoryContextNotes.join('; ')}。`,
        },
      ]
    : [];

  // Findings the convergence posture deferred — Suggestions, and the
  // axes-classified Criticals (#10291): disclosed on EVERY event, never
  // capping. The disclosure is the record the round
  // discipline demands — a deferral silently dropped is a finding lost, and
  // a deferral that capped would withhold the incremental anchor and
  // regenerate exactly the full-diff re-review the posture exists to end.
  // Entries are model-written: newlines collapse the way the cannot-tell
  // entries collapse, and the list is capped like the budget-gap lines — an
  // unbounded join would drown the verdict it rides on. The round number is
  // the same side-file read the ledger marker stamps (one read, passed in),
  // so the clause and the marker cannot disagree about which round deferred.
  // Both dimensions are bounded (module-scoped constants — verdictLine reads
  // the line cap too): entries are model-written with no upstream cap, and
  // twenty 4,000-char entries would put an ~80 KB block into a body GitHub
  // rejects outright at 65,536, losing the whole review over its own
  // footnote. 240 chars holds a `file:line — title` line with room to
  // spare; the findings artifact keeps every entry whole.
  //
  // 日本語
  // 収束姿勢が先送りした指摘 — Suggestion と、軸で分類された Critical（#10291）: 「すべての」イベントで開示し、決して上限を
  // 課さない。開示はラウンドの規律が要求する記録 — 黙って落とされた先送りは失われた指摘であり、上限を課す先送りは増分アンカーを
  // 保留させ、姿勢が終わらせるために存在する差分全体の再レビューをまさに再発生させてしまう。エントリはモデルが書く: 改行は
  // cannot-tell のエントリと同様に潰し、一覧は予算の欠落の行と同様に上限で抑える — 上限の無い連結は、それが乗る判定を埋もれ
  // させる。ラウンド番号は台帳マーカーが刻むのと同じサイドファイルの読み込み（1 回読み、受け渡し）なので、節とマーカーが
  // どのラウンドが先送りしたかで食い違うことはない。両方の次元を抑える（モジュールスコープの定数 — verdictLine も行数上限を
  // 読む）: エントリはモデルが書き上流に上限が無く、4,000 文字のエントリ 20 件は約 80 KB のブロックを、GitHub が 65,536 で
  // 即座に拒否する本文に入れ、自分の脚注のせいでレビュー全体を失う。240 文字あれば `file:line — title` の行が余裕で収まり、
  // findings 成果物はすべてのエントリを丸ごと保持する。
  const deferredShown = deferredSuggestions
    .slice(0, MAX_DEFERRED_SUGGESTION_LINES)
    .map(renderDeferredEntry)
    .map(boundDeferredLine);
  const deferredMore = deferredSuggestions.length - deferredShown.length;
  // Clamped exactly as the marker stamp is: `prevRound` can BE the cap
  // (parseLedger accepts round == LEDGER_MAX_ROUND), and an unclamped +1
  // here named a past-cap round beside a round-at-cap marker.
  //
  // 日本語
  // マーカーの刻印とまったく同じにクランプする: `prevRound` は上限「そのもの」でありうる（parseLedger は round ==
  // LEDGER_MAX_ROUND を受け入れる）ので、ここでクランプしない +1 は、上限ちょうどのマーカーの横で上限を超えたラウンドを名指していた。
  const deferredRound = deferredSuggestions.length
    ? Math.min(prevRound + 1, LEDGER_MAX_ROUND)
    : 0;
  // The unlicensed-deferral disclosure precedes the list it disclaims: the
  // findings stay visible, but nothing may read the paragraph below as a
  // sanctioned deferral when the posture never licensed one.
  //
  // 日本語
  // 無許可の先送りの開示は、それが但し書きを付ける一覧より前に置く: 指摘は見えたままだが、姿勢が一度も許可していないのに、
  // 下の段落を認められた先送りと読めるものがあってはならない。
  const unlicensedDeferralBlock: Bi[] =
    unlicensedDeferral === null
      ? []
      : [
          {
            keep: 1,
            en: `⚠️ ${deferredSuggestions.length} finding(s) were deferred without a posture licence — ${unlicensedDeferral}. They are listed in this body when it has room for them, and always in the terminal report and this run's findings artifact; this verdict is capped either way: findings may be under-posted this round.`,
            zh: `⚠️ ${deferredSuggestions.length} 条发现在姿态未授权的情况下被延后——${unlicensedDeferral}。正文空间允许时会列出清单，完整内容始终在终端报告与本次运行的 findings 工件中；无论如何本判定已被限制：本轮发现可能未被完整发布。`,
          },
        ];
  // The floor-enforcement disclosure rides INSIDE the deferral block so
  // every event branch that renders the list renders the sentence — a
  // reroute the body never mentions would make the posted record disagree
  // with the drafted set the orchestrator saw. Not a cap: the finding is
  // recorded two lines down; what changed is the posting surface, and the
  // policy that changed it is the operator's own floor.
  // One count basis end to end: every moved comment contributes exactly one
  // constructed entry to the list (no dedup — see the merge comment), so
  // the note's N, `floorEnforced.length`, and the entries this sentence
  // points at can never disagree. The "below" claim turns cap-aware the
  // moment the enforced entries themselves overflow the rendered line cap:
  // the enforced-first ordering guarantees the first
  // MAX_DEFERRED_SUGGESTION_LINES of them render, and past that the note
  // must say where the rest went rather than assert a list that truncated
  // them — the overflow identities survive in the run report, and a
  // universal "listed below" over an absent entry is a false record on
  // exactly the accuracy surface this disclosure exists for.
  //
  // 日本語
  // 下限強制の開示は先送りブロックの「中」に乗るので、一覧を描画するすべてのイベント分岐がその文も描画する — 本文が一度も
  // 触れない付け替えは、投稿された記録を、オーケストレーターが見た起草集合と食い違わせてしまう。上限ではない: 指摘は 2 行下に
  // 記録されており、変わったのは投稿面で、それを変えた方針は運用者自身の下限である。
  // 最初から最後まで件数の基準は一つ: 移されたコメントはそれぞれちょうど 1 つの構築エントリを一覧に寄与する（重複排除なし —
  // マージのコメントを参照）ので、注記の N、`floorEnforced.length`、この文が指すエントリが食い違うことはない。「下記」という
  // 主張は、強制されたエントリ自体が描画の行数上限をあふれた瞬間に上限を意識したものになる: 強制されたものを先にする順序は、
  // その最初の MAX_DEFERRED_SUGGESTION_LINES 件が描画されることを保証し、それを超えたら注記は、それらを切り捨てた一覧を主張
  // するのではなく残りがどこへ行ったかを言わなければならない — あふれた識別子は実行レポートに残り、存在しないエントリの上での
  // 一律の「下記に記載」は、この開示が存在するまさにその正確さの面での誤った記録になる。
  const enforcedEntries = new Set<DeferredEntry>(reroute.entries);
  const enforcedShown = deferredSuggestions
    .slice(0, MAX_DEFERRED_SUGGESTION_LINES)
    .filter((e) => enforcedEntries.has(e)).length;
  const enforcedOverflow = reroute.entries.length - enforcedShown;
  // Why the floor engaged, when it engaged ahead of the round-6 schedule:
  // the signal-driven trigger (#9903) is the one posture change the round's
  // own prose never announced, so an unexplained critical floor at round 4
  // would read as a pipeline fault. Stated with the streak that armed it;
  // absent under every other kind, whose causes the operator either set
  // (explicit) or can derive from the round number (auto-resolved).
  //
  // 日本語
  // ラウンド 6 の予定より早く発動したときに、なぜ下限が発動したか: 信号駆動のトリガー（#9903）は、ラウンド自身の散文が一度も
  // 告げなかった唯一の姿勢変化なので、ラウンド 4 での説明の無い critical 下限はパイプラインの不具合に見えてしまう。それを作動
  // させた streak と共に述べる。それ以外の種類では存在しない — それらの原因は運用者が設定したか（explicit）、ラウンド番号から
  // 導出できる（auto-resolved）。
  const signalFloorNote =
    convergence?.criticalFloorKind === 'auto-signaled'
      ? {
          en: ` — the floor engaged early: the first-time-finding rate has not fallen for ${convergence.flatRounds ?? 0} consecutive round(s)`,
          zh: `——发布下限因首次发现速率连续 ${convergence.flatRounds ?? 0} 轮未下降而提前生效`,
        }
      : { en: '', zh: '' };
  // Named by severity: a moved Critical (#10291) is the one move a reader
  // would not expect from a "floor", so the sentence says which axes moved
  // it rather than folding it into a Suggestion count.
  //
  // 日本語
  // 重大度ごとに名指す: 移された Critical（#10291）は、「下限」から読み手が予想しない唯一の移動なので、文は Suggestion の件数に
  // 畳み込むのではなく、どの軸がそれを移したかを言う。
  const enforcedSuggestions = reroute.entries.filter(
    (e) => e.severity === 'Suggestion',
  ).length;
  const enforcedCriticals = reroute.entries.length - enforcedSuggestions;
  const enforcedWhat = {
    en: [
      enforcedSuggestions > 0 ? `${enforcedSuggestions} Suggestion(s)` : '',
      enforcedCriticals > 0
        ? `${enforcedCriticals} fails-closed, new-surface Critical(s)`
        : '',
    ]
      .filter((s) => s !== '')
      .join(' and '),
    zh: [
      enforcedSuggestions > 0 ? `${enforcedSuggestions} 条 Suggestion` : '',
      enforcedCriticals > 0
        ? `${enforcedCriticals} 条 fails-closed 且 new-surface 的 Critical`
        : '',
    ]
      .filter((s) => s !== '')
      .join('和'),
  };
  const floorEnforcedNote: Bi[] =
    reroute.entries.length > 0
      ? [
          {
            en: `${enforcedWhat.en} were drafted inline past the resolved critical posting floor${signalFloorNote.en}; the CLI moved them into the deferral list below (floor enforcement${enforcedOverflow > 0 ? ` — ${enforcedShown} listed, ${enforcedOverflow} more inside the overflow count` : ''}).`,
            zh: `${enforcedWhat.zh} 在已解析的 critical 发布下限之外被起草为行内评论${signalFloorNote.zh}；CLI 已将其移入下方延后清单（下限强制执行${enforcedOverflow > 0 ? `——列出 ${enforcedShown} 条，其余 ${enforcedOverflow} 条计入溢出计数` : ''}）。`,
          },
        ]
      : [];
  // The Criticals the posture deferred by their axes (#10291), in either
  // channel: the header names them, because "deferred, not a blocker" is a
  // sentence the reader expects over Suggestions and must be told applies
  // to a Critical only under the ONE combination the floor defers.
  //
  // 日本語
  // 姿勢が軸によって先送りした Critical（#10291）。どちらの経路でも: 見出しがそれを名指す。「先送り、ブロッカーではない」は
  // 読み手が Suggestion について予想する文であり、それが Critical に当てはまるのは下限が先送りする「唯一の」組み合わせの下だけだと
  // 伝えなければならないからである。
  const deferredCriticals = deferredSuggestions.filter(
    (e) => e.severity === 'Critical',
  ).length;
  const deferredCriticalNote =
    deferredCriticals > 0
      ? {
          en: `; ${deferredCriticals} Critical(s) among them are deferred by their axes — fails-closed on new surface, where no wrong result is certified and the merge base had neither the surface nor the defect — and remain follow-up work recorded in the findings artifact`,
          zh: `；其中 ${deferredCriticals} 条 Critical 按其失败方向与对照基线延后——fails-closed 且 new-surface：未认证任何错误结果，且 merge base 既无该功能面也无该缺陷——作为后续工作记录在 findings 工件中`,
        }
      : { en: '', zh: '' };
  const deferredSuggestionsBlock: Bi[] = deferredSuggestions.length
    ? [
        ...floorEnforcedNote,
        {
          // Rank 1: the display of findings the review deliberately did NOT
          // request is the first CONTENT rank to yield when the body
          // overflows — only the operator-facing mechanism-health note
          // (rank -1) goes before it — and the artifact and the terminal
          // report keep every entry whole.
          //
          // 日本語
          // 段 1: レビューが意図的に要求「しなかった」指摘の表示は、本文があふれたときに最初に譲る「内容」の段 — それより先に行くのは
          // 運用者向けの仕組みの健全性の注記（段 -1）だけ — で、成果物と端末レポートはすべてのエントリを丸ごと保持する。
          trim: 1,
          // The marker is how later tooling (an agent collecting deferred
          // Suggestions across rounds) locates the block — the prose heading
          // alone is the only other anchor, and rewording it must not break
          // that lookup. It rides the SAME fragment so a budget trim drops
          // the pointer with the list it would point at. The blank line is
          // load-bearing: an HTML block swallowing the next line is the
          // CommonMark quirk the ack/fallback markers already document.
          //
          // 日本語
          // マーカーは後のツール（ラウンドをまたいで先送り Suggestion を集めるエージェント）がブロックを見つけるための手段 — 散文の
          // 見出しが他の唯一のアンカーで、その言い回しを変えてもその検索を壊してはならない。マーカーは「同じ」断片に乗るので、予算に
          // よる切り詰めは、それが指す一覧と一緒に参照も落とす。空行は重要: HTML ブロックが次の行を飲み込むのは、ack/fallback の
          // マーカーがすでに記録している CommonMark の癖である。
          en: `<!-- qwen-review-deferred -->\n\nDeferred under the convergence posture (round ${deferredRound}, not a blocker)${signalFloorNote.en} — recorded, not requested in this round${deferredCriticalNote.en}:\n\n${deferredShown
            .map((entry) => `- ${mdField(entry)}`)
            .join(
              '\n',
            )}${deferredMore > 0 ? `\n- …and ${deferredMore} more (see the run report)` : ''}`,
          zh: `收敛姿态下延后（第 ${deferredRound} 轮，非阻断）${signalFloorNote.zh}——已记录，本轮不要求修改${deferredCriticalNote.zh}：共 ${deferredSuggestions.length} 条（原文未翻译，列表见上方英文部分）。`,
        },
      ]
    : [];

  // The persistently-critical residual-risk advisory (#9410): disclosed on
  // every event the shape can reach when the carried telemetry shows the
  // loop will not self-converge via the floor — the assessment only fires
  // when this round stands behind a Critical, which is REQUEST_CHANGES by
  // construction (or COMMENT when an unverified arm softens it), so those
  // two branches render the block and the composed-JSON field rides every
  // branch's return object. Non-capping and advisory-only — it never moves
  // the event, never caps, and its own text disclaims it ("does not
  // block"). Bounded by construction: fixed prose plus a count, no model
  // text, so it cannot balloon the body it rides.
  //
  // `trim: 0` — its OWN rank, and the slot the observation vacated when it
  // moved to last. The order here is by what a dropped block costs its
  // reader, and this one costs the least after the health note: the
  // maintainer it is written for receives it whole on the terminal
  // `RESIDUAL-RISK:` line AND in the composed JSON, which the persisted
  // artifact carries. The deferral list below it keeps one copy (the
  // findings artifact), the dedup disclosure below that keeps the dedup
  // report on disk, the disclosures below that keep none but the
  // terminal report, and the observation last is the author's only sentence
  // about the shape of the loop. Sharing a rank with any of them is what
  // the trim notice cannot survive: it names what a rank drops, and rank
  // 1's findings-artifact pointer is true only of the deferral list — a
  // dropped advisory once posted a notice naming a deferral list that never
  // existed.
  //
  // 日本語
  // 持続的に critical な残留リスクの助言（#9410）: 持ち回ったテレメトリが、ループが下限によって自ら収束しないことを示すとき、
  // この形が到達しうるすべてのイベントで開示する — 評価はこのラウンドが Critical を支持するときにしか発火せず、それは構造上
  // REQUEST_CHANGES（または未検証の分岐が緩めた場合の COMMENT）なので、その 2 つの分岐がブロックを描画し、組み立てた JSON の
  // フィールドはすべての分岐の戻りオブジェクトに乗る。上限を課さない助言のみ — イベントを動かさず、上限も課さず、自身のテキストが
  // それを否認する（「does not block」）。構造上有界: 固定の散文と件数で、モデルのテキストは無いので、乗る本文を膨らませることはない。
  //
  // `trim: 0` — 独自の段で、観察が最後に移ったときに空いた枠。ここでの順序は、落としたブロックが読み手に負わせるコストによる。
  // これは健全性の注記の次に最もコストが小さい: 想定読者であるメンテナーは、端末の `RESIDUAL-RISK:` 行と、永続化される成果物が
  // 運ぶ組み立てた JSON の「両方」でそれを丸ごと受け取る。その下の先送り一覧は写しを 1 つ（findings 成果物）、さらに下の重複排除の
  // 開示はディスク上の重複排除レポートを、その下の開示は端末レポート以外に何も保たず、最後の観察はループの形についての作者向けの
  // 唯一の文である。どれかと段を共有すると切り詰め通知が成り立たない: 通知は段が落とすものを名指し、段 1 の findings 成果物への
  // 参照は先送り一覧にしか当てはまらない — 落とした助言が、存在しなかった先送り一覧を名指す通知をかつて投稿した。
  const residualRiskBlock: Bi[] = residualRisk
    ? [
        {
          trim: 0,
          ...convergenceAdvisory(residualRisk),
        },
      ]
    : [];

  // The fix-audit round-shape disclosure (#10104), non-capping: when the
  // capture resolved the critical posture, the round's SHAPE changed — the
  // fan-out covered the delta and its seams instead of the full territory,
  // and the reverse-audit waves narrowed. Each is a reduction the
  // posted record must own rather than leave to a diff of agent counts, the
  // same accounting rule the retirement and floor-enforcement notes follow.
  //
  // 日本語
  // fix-audit ラウンドの形の開示（#10104）。上限は課さない: キャプチャが critical の姿勢を解決したとき、ラウンドの「形」が変わった —
  // ファンアウトは領域全体ではなく差分とその継ぎ目をカバーし、リバース監査のウェーブは狭まった。どれも縮小であり、投稿される記録は
  // エージェント数の差分に任せるのではなく自らそれを引き受けなければならない — 退役と下限強制の注記が従うのと同じ帳簿の規則。
  const fixAuditCauseEn =
    fixAudit?.cause === 'explicit'
      ? 'the operator-set critical floor'
      : fixAudit?.cause === 'flat-trend'
        ? 'the flat first-time-finding trend'
        : fixAudit?.cause === 'round'
          ? 'the round schedule'
          : 'the critical posting floor';
  const fixAuditCauseZh =
    fixAudit?.cause === 'explicit'
      ? '操作者显式设置的 critical 下限'
      : fixAudit?.cause === 'flat-trend'
        ? '首次发现速率持平的信号'
        : fixAudit?.cause === 'round'
          ? '轮次日程'
          : 'critical 发布下限';
  // The deferral claim states what THIS round's floor actually ENFORCED —
  // the strict reading `floorEnforcedReroute` acted on — not the reporting
  // reading: the two diverge on a floor the state omitted, which the
  // report folds to `auto` (the plan arm resolves it) while enforcement
  // fails open, and keying the claim off the reporting reading posted
  // "recorded and deferred" beside the very Suggestions posting inline in
  // the same body.
  //
  // 日本語
  // 先送りの主張は、このラウンドの下限が実際に「強制した」もの — `floorEnforcedReroute` が基づいて動いた厳格な読み — を述べ、
  // 報告側の読みではない: 2 つは状態が省いた下限で食い違い、レポートはそれを `auto` に畳み込む（計画の分岐が解決する）一方、強制は
  // フェイルオープンする。報告側の読みで主張をキーにすると、同じ本文でインラインに投稿されているまさにその Suggestion の横で
  // 「記録して先送りした」と投稿してしまった。
  const fixAuditFloorEngaged = convergence?.floorEnforcementEngaged === true;
  // Named, not implied (#10136 round 23): where the CLI-side arms could not
  // reach the resolution themselves, the licence for this round's posting
  // half is the plan's own record — CLI-written content behind a
  // MODEL-written path. The round already states the coverage it gave up;
  // this states what vouched the posting side of the same posture.
  //
  // 日本語
  // 暗示ではなく名指す（#10136 ラウンド 23）: CLI 側の分岐が自ら解決に達せなかった場合、このラウンドの投稿側の半分の許可は計画自身の
  // 記録 — CLI が書いた内容だがパスはモデルが書く — である。ラウンドはすでに諦めたカバレッジを述べている。これは同じ姿勢の投稿側を
  // 何が保証したかを述べる。
  const planLicenceEn =
    convergence?.planOnlyFloorLicence === true
      ? " The licence for that floor is the capture's own plan record: the " +
        'compose-side facts could not re-derive the posture this round, so ' +
        'the shape and its posting bar rest on the same file.'
      : '';
  const planLicenceZh =
    convergence?.planOnlyFloorLicence === true
      ? '该下限的依据是 capture 自己的 plan 记录：本轮 compose 侧的事实无法重推出该姿态，' +
        '因此形态与其发布下限依据同一个文件。'
      : '';
  // The open-floor sentence names its true cause, and the causes are THREE
  // distinct facts: an explicit `suggestion` floor the operator set, a
  // floor the state omitted, and a present value the module cannot read —
  // the strict reading fails open on all of them. Keying the split on the
  // REPORTING resolution folded the third into the first: the compose state
  // is model-written, and a transcribed drift ("critcal", "blocker", "")
  // beside the plan record posted "the operator turned the posture off" —
  // an operator intent that never happened.
  //
  // 日本語
  // オープンな下限の文はその本当の原因を名指し、原因は 3 つの異なる事実: 運用者が設定した明示的な `suggestion` 下限、状態が省いた
  // 下限、そしてモジュールが読めない値の存在 — 厳格な読みはそのどれでもフェイルオープンする。報告側の解決で分岐させると 3 つ目が
  // 1 つ目に畳み込まれた: compose の状態はモデルが書くもので、計画記録の横の書き写しの揺れ（"critcal"、"blocker"、""）が
  // 「運用者が姿勢をオフにした」と投稿した — 一度も存在しなかった運用者の意図である。
  const fixAuditOpenCauseEn =
    floorRaw === 'suggestion'
      ? '(the operator turned the posture off)'
      : input.severityFloor === undefined || input.severityFloor === null
        ? '(the floor record was absent, and the enforcement reading fails open)'
        : '(the state carried a floor value this module cannot read, and the strict reading cannot act on it)';
  const fixAuditOpenCauseZh =
    floorRaw === 'suggestion'
      ? '（操作者关闭了该姿态）'
      : input.severityFloor === undefined || input.severityFloor === null
        ? '（下限记录缺失，强制读取按开放放行）'
        : '（状态携带了本模块无法识别的下限值，强制读取无法对其生效）';
  // Beside a non-empty deferral list the open arm may not assert the
  // no-withholding universal the very same body falsifies: deferral IS the
  // floor's withholding in this module's terminology — the convergence
  // posture IS the floor resolution — so beside the list the sentence owns
  // what the open arm DID (the backstop moved nothing) and routes the
  // deferrals to the posture, never to a resolved floor (#10136). The
  // empty-list arm keeps the universal. Beside an explicit `suggestion`
  // floor the deferrals have NO posture to be routed by — the operator
  // turned it off, and the licence chain above stamps them unlicensed
  // (`unlicensedDeferral`) — so that arm says exactly that, in the same
  // body the licence sentence caps (#10136 R13-1).
  //
  // 日本語
  // 空でない先送り一覧の横では、オープン分岐は、同じ本文そのものが反証する「何も保留しなかった」という全称の主張をしてはならない:
  // このモジュールの用語では先送り「こそ」下限による保留であり — 収束姿勢「こそ」下限の解決 — なので、一覧の横では文はオープン
  // 分岐が「したこと」（安全網は何も移さなかった）を引き受け、先送りを解決済みの下限ではなく姿勢に帰する（#10136）。空の一覧の
  // 分岐は全称の主張を保つ。明示的な `suggestion` 下限の横では、先送りを帰すべき姿勢が「無い」 — 運用者がそれをオフにし、上の許可の
  // 連鎖はそれらを無許可と刻む（`unlicensedDeferral`）— ので、その分岐はまさにそう言う。許可の文が上限を課すのと同じ本文で（#10136 R13-1）。
  const fixAuditOpenTailEn =
    deferredSuggestions.length > 0
      ? floorRaw === 'suggestion'
        ? ', so the mechanical backstop moved nothing — the deferrals ' +
          'listed below carry no posture licence (the operator turned the ' +
          'posture off), and this verdict is capped for them; only the ' +
          'narrowed shape above applied.'
        : ', so the mechanical backstop moved nothing — the deferrals listed ' +
          'below were routed by the convergence posture, not moved by a ' +
          'resolved floor; only the narrowed shape above applied.'
      : ', so no finding was withheld by a floor — only the narrowed shape ' +
        'above applied.';
  const fixAuditOpenTailZh =
    deferredSuggestions.length > 0
      ? floorRaw === 'suggestion'
        ? '，机械兜底未移动任何内容——下方列出的延后没有姿态授权（操作者关闭了该姿态），本判定因此受限；只有上述收窄形态生效。'
        : '，机械兜底未移动任何内容——下方列出的延后由收敛姿态路由，而非已解析下限的移动；只有上述收窄形态生效。'
      : '，没有任何发现被下限扣留——只有上述收窄形态生效。';
  // The engaged arm asserts a below-Critical deferral only beside one
  // (#10136 R16-1): the merged list the deferral block renders carries
  // Criticals too — the fails-closed/new-surface ones the axes defer, from
  // the reroute and the model channel alike — so a list holding only those
  // has NO finding below Critical in it, and "findings below Critical were
  // recorded and deferred" would name findings that do not exist. Keyed
  // on the same merged list `deferredCriticals` reads. With nothing
  // deferred at all the floor either saw nothing below Critical, or only
  // the pre-confirmed deterministic findings it leaves inline — which is
  // what `suggestionsInline` counts once enforcement has moved everything
  // else.
  //
  // 日本語
  // 発動した分岐が Critical 未満の先送りを主張するのは、それが一覧にある場合だけ（#10136 R16-1）: 先送りブロックが描画するマージ
  // 済み一覧は Critical も持つ — 付け替えとモデル経路の両方から、軸によって先送りされた fails-closed/new-surface のもの — ので、
  // それだけを持つ一覧には Critical 未満の指摘が「無く」、「Critical 未満の指摘は記録して先送りした」は存在しない指摘を名指すことに
  // なる。`deferredCriticals` が読むのと同じマージ済み一覧をキーにする。何も先送りされていない場合、下限は Critical 未満を何も見な
  // かったか、インラインに残す事前確認済みの決定的な指摘だけを見た — 強制が他をすべて移した後に `suggestionsInline` が数えるのがそれ。
  const deferredBelowCritical = deferredSuggestions.some(
    (e) => e.severity !== 'Critical',
  );
  const fixAuditFloorEn = fixAuditFloorEngaged
    ? deferredBelowCritical
      ? 'Findings below Critical were recorded and deferred, never posted — except pre-confirmed `[build]`/`[test]`/`[probe]` findings, which stay inline at any floor.'
      : deferredSuggestions.length > 0
        ? 'The deferred findings below are Criticals deferred by their axes (fails-closed on new surface) — nothing below Critical was withheld this round' +
          (suggestionsInline > 0
            ? ', and the pre-confirmed `[build]`/`[test]`/`[probe]` findings below Critical stay inline at any floor.'
            : '.')
        : suggestionsInline > 0
          ? 'The floor was engaged and nothing was deferred this round; the only Suggestions the floor leaves inline are pre-confirmed `[build]`/`[test]`/`[probe]` findings, which stay inline at any floor.'
          : 'The floor was engaged and nothing below Critical reached it this round — any such finding would have been recorded and deferred, never posted (pre-confirmed `[build]`/`[test]`/`[probe]` findings excepted).'
    : // Attributed to the READING it is keyed on, never to "the floor"
      // (#10136 R23-1). The two readings diverge on exactly one state — an
      // absent floor record beside a postured plan — because the reporting
      // one folds absence to `auto` while the enforcement one does not, and
      // that state is the documented default. Said of the floor itself, the
      // sentence contradicted the marker's `floor: c` and the
      // mechanism-health note in the same body.
      //
      // 日本語
      // それがキーにする「読み」に帰し、決して「下限」には帰さない（#10136 R23-1）。2 つの読みが食い違うのはちょうど一つの状態 —
      // 姿勢のある計画の横で下限の記録が無い — で、報告側は欠落を `auto` に畳み込むが強制側はしないからであり、その状態は文書化された
      // 既定である。下限そのものについてそう言うと、文はマーカーの `floor: c` と、同じ本文の仕組みの健全性の注記と矛盾した。
      "The posting floor's ENFORCEMENT reading resolved OPEN at compose " +
      'time this round ' +
      fixAuditOpenCauseEn +
      fixAuditOpenTailEn;
  const fixAuditFloorZh = fixAuditFloorEngaged
    ? deferredBelowCritical
      ? '低于 Critical 的发现只记录延后，不发布——除了预确认的 `[build]`/`[test]`/`[probe]` 发现，它们在任何下限下都留在行内。'
      : deferredSuggestions.length > 0
        ? '下方延后的发现都是按其轴向延后的 Critical（新表面上的 fails-closed）——本轮没有任何低于 Critical 的发现被扣留' +
          (suggestionsInline > 0
            ? '，预确认的 `[build]`/`[test]`/`[probe]` 低于 Critical 的发现在任何下限下都留在行内。'
            : '。')
        : suggestionsInline > 0
          ? '下限已生效且本轮没有延后；下限唯一留在行内的 Suggestion 是预确认的 `[build]`/`[test]`/`[probe]` 发现，它们在任何下限下都留在行内。'
          : '下限已生效，本轮没有任何低于 Critical 的发现触及它——若有，也只会记录延后、不发布（预确认的 `[build]`/`[test]`/`[probe]` 发现除外）。'
    : '但本轮发布下限的**执行读法**在 compose 期解析为开放' +
      fixAuditOpenCauseZh +
      fixAuditOpenTailZh;
  const fixAuditShapeBlock: Bi[] = fixAudit
    ? [
        {
          trim: 2,
          en:
            `Round shape: this re-review ran as a fix-audit round under the critical ` +
            `posting posture (engaged by ${fixAuditCauseEn}) — the territory fan-out ` +
            `covered the commits since the previous round` +
            (fixAudit.interactionFiles > 0
              ? ' plus their import-seam interaction files'
              : ' (no still-clean importer re-entered the scope)') +
            `, and the reverse-audit waves ` +
            `re-launched delta territories under the ordinary retirement ` +
            `rules (a twice-dry one only on its cold-check rounds) and ` +
            `non-delta chunks the previous waves could not certify dry (a ` +
            `yield, an uncertified receipt, or no audit history keeps a ` +
            `chunk in the wave; a dry receipt returns it to the ordinary ` +
            `retirement rules when it shares its launch with a yield or ` +
            `uncertified receipt — rounds 1 and 2, the convergence pair, are ` +
            `one launch — was built on the same findings-list bytes as one, ` +
            `was built before one came back, ` +
            `or ran in a different session from some earlier return that was ` +
            `not dry, or beside one no session stamped). ` +
            `${fixAuditFloorEn}${planLicenceEn}`,
          zh:
            `轮次形态：本次 re-review 以 critical 发布姿态下的 fix-audit 轮运行` +
            `（由${fixAuditCauseZh}触发）——领地扇出只覆盖上一轮以来的 commits` +
            (fixAudit.interactionFiles > 0
              ? ' 及其 import 接缝 interaction 文件'
              : '（没有仍然干净的 importer 重新进入范围）') +
            `，反向审计各波按普通退役规则重发 delta ` +
            `领地（两次干燥的只在其冷检轮重发），并重发此前各波未能证实干燥的非 delta ` +
            `chunk（出过发现、收据未认证或无审计历史，` +
            `都会让 chunk 留在波内；干燥收据若与出过发现或未认证的收据属于同一次启动` +
            `——第 1、2 轮的收敛对算作一次启动——或与之使用字节完全相同的发现清单，或构建于这类收据返回之前，` +
            `又或与此前某个非干燥返回不在同一个会话里（或该返回没有会话戳），则该 chunk 回到普通退役规则）。` +
            `${fixAuditFloorZh}${planLicenceZh}`,
        },
      ]
    : [];

  // The not-reviewed disclosures yield after the deferral display and before
  // the convergence observation: they say what the review could not certify,
  // which the verdict's own cap already carries, so trimming them costs
  // detail rather than the claim. (`notReviewedParts` itself stays untagged
  // — the length checks below ask about presence, not about rank.)
  // Each part is its own PARAGRAPH of model-named subjects and reasons, so
  // an unbalanced raw opener in one — `<details>`, or a RAWTEXT element
  // like `<textarea>`/`<style>`/`<script>` whose content model swallows
  // markup wholesale — left the element open over the blockers, the
  // disclosures and the footer, exactly as it did for `bodyCriticals`
  // before the escape moved there (#9940 review, round 30 reverse audit).
  //
  // FOLDED FIRST, the way `ingestEntryList` folds every sibling channel.
  // These parts interpolate model-written names and reasons that reach
  // them through `toStringList` and `stripCommentGrammar`, neither of
  // which gates a newline — the ONE multi-line string this escape is ever
  // handed, and the one every block-structure hole four review rounds
  // found needed: an HTML block interrupting a paragraph, a fence, an
  // indented block, a lazy continuation. A disclosure sentence has no use
  // for a line break, and folding it leaves the escape the single-line
  // problem it can actually decide (#9940 review, round 31 reverse audit).
  //
  // 日本語
  // 未レビューの開示は先送りの表示の後、収束の観察の前に譲る: それらはレビューが何を認証できなかったかを言い、それは判定自身の
  // 上限がすでに運んでいるので、切り詰めても失うのは主張ではなく詳細である。（`notReviewedParts` 自体はタグ無しのまま — 下の長さの
  // 検査は段ではなく存在を問う。）
  // 各部品は、モデルが名指した対象と理由の独立した「段落」なので、その中の対にならない生の開始 — `<details>`、または内容モデルが
  // マークアップを丸ごと飲み込む `<textarea>`/`<style>`/`<script>` のような RAWTEXT 要素 — は、エスケープがそこへ移る前の
  // `bodyCriticals` とまったく同じく、ブロッカー・開示・フッターの上で要素を開いたままにした（#9940 のレビュー、ラウンド 30 の
  // リバース監査）。
  //
  // `ingestEntryList` が兄弟の経路すべてを畳むのと同じように、「最初に畳む」。これらの部品は、`toStringList` と
  // `stripCommentGrammar` を通って届くモデルが書いた名前と理由を埋め込むが、どちらも改行を止めない — このエスケープが渡される
  // 唯一の複数行の文字列であり、4 回のレビューラウンドが見つけたブロック構造の穴すべて（段落を割り込む HTML ブロック、フェンス、
  // インデントされたブロック、遅延継続行）を必要としたのがこれだった。開示の文に改行は不要で、畳めばエスケープは実際に判断できる
  // 1 行の問題になる（#9940 のレビュー、ラウンド 31 のリバース監査）。
  const notReviewedForBody: Bi[] = notReviewedParts.map((p) => ({
    ...p,
    en: escapeTagOpeners(collapseEntry(p.en)),
    zh: escapeTagOpeners(collapseEntry(p.zh)),
    trim: 2,
  }));

  // The convergence observation: rendered on every event, capping nothing,
  // and only when a signal actually fired. It sits beside the other
  // disclosure paragraphs because it is addressed to the same reader — the
  // author deciding what to do next — and it is deliberately the only
  // paragraph here that comments on the SHAPE of the review history rather
  // than on the diff.
  //
  // `trim: 3` — the LAST rank the ladder sheds, and the reason is
  // arithmetic. Rendered bilingually this paragraph runs 603 characters when
  // only the volume signal fired, 1,510 with three clusters, and 2,372 with
  // the clusters, the evidence caveats and the land reading together —
  // against a body budget of 56,830. Shed second (it was trim rank 0, the
  // slot the residual-risk advisory holds now), it could
  // pay for at most 4% of an overflow, so any overflow larger than itself
  // spent it and then went on to spend the deferral list and the
  // not-reviewed disclosures anyway. On the rounds this fires on — the
  // high-volume ones — that is the normal case, not the edge: the author
  // lost the only sentence about the SHAPE of the loop and lost the
  // disclosures too.
  //
  // It is still ranked rather than untagged: if the body genuinely cannot
  // hold the blockers, an advisory must yield, and being ranked is what
  // makes the trim notice name it when it does. It is ranked LAST because
  // it is the cheapest block to keep and the only one whose reader is the
  // author of the pull request alone — the deferral list has a second
  // durable copy in the findings artifact, the dedup disclosure in the
  // dedup report on disk, the disclosures are restated in
  // the terminal report, and the mechanism-health note above it is written
  // for the operator, who has the `HEALTH:` line. This paragraph is the
  // whole of what this pipeline tells a PR author about a loop that is not
  // settling; shedding it early bought almost nothing and cost exactly that.
  //
  // A rank of its own, not a share of the deferral list's: every notice
  // surface keys on the RANK, not on what actually went — the rank's name,
  // the artifact pointer, `bodyTrim.deferralList` — so sharing rank 1 made a
  // round that shed only this paragraph post a notice naming a
  // "deferred-findings list" that never existed and point the author at
  // artifact entries that do not exist. Its own rank names itself, carries
  // no artifact pointer, and leaves `deferralList` false.
  //
  // 日本語
  // 収束の観察: すべてのイベントで描画し、何にも上限を課さず、信号が実際に発火したときだけ出す。他の開示段落の横に置くのは、
  // 同じ読み手 — 次に何をするか決める作者 — に向けたものだからであり、ここで差分ではなくレビュー履歴の「形」について語る唯一の
  // 段落であるのは意図的である。
  //
  // `trim: 3` — 段階処理が「最後」に落とす段で、理由は計算にある。二言語で描画すると、この段落は量の信号だけが発火したときで
  // 603 文字、クラスタ 3 つで 1,510 文字、クラスタ・証拠の但し書き・land の読みを合わせると 2,372 文字 — 本文予算 56,830 文字に
  // 対して。2 番目に落としていたとき（以前は段 0、今は残留リスクの助言が持つ枠）は、あふれのせいぜい 4% しか賄えず、それより
  // 大きいあふれは結局これを使い果たした上で、先送り一覧と未レビューの開示も使った。これが発火するラウンド — 量の多いラウンド —
  // ではそれが普通のケースで、端のケースではない: 作者はループの「形」についての唯一の文を失い、開示も失った。
  //
  // それでもタグ無しではなく段を付ける: 本文が本当にブロッカーを収められないなら助言は譲らなければならず、段があるからこそ
  // そのとき切り詰め通知がそれを名指せる。最後の段にするのは、保持するのに最も安いブロックであり、読み手が PR 作者だけである
  // 唯一のものだから — 先送り一覧は findings 成果物に、重複排除の開示はディスク上の重複排除レポートに 2 つ目の永続的な写しを
  // 持ち、開示は端末レポートで繰り返され、上の仕組みの健全性の注記は `HEALTH:` 行を持つ運用者向けに書かれている。この段落は、
  // このパイプラインが収束しないループについて PR 作者に伝えることのすべてであり、早く落としてもほとんど何も得られず、まさに
  // それを失った。
  //
  // 先送り一覧の段の共有ではなく独自の段: すべての通知面は実際に落ちたものではなく「段」 — 段の名前、成果物への参照、
  // `bodyTrim.deferralList` — をキーにするので、段 1 を共有すると、この段落だけを落としたラウンドが存在しない「延後発見清単」を
  // 名指す通知を投稿し、存在しない成果物エントリを作者に指し示した。独自の段なら自分自身を名指し、成果物への参照を持たず、
  // `deferralList` を false のままにする。
  //
  // Is the MECHANISM working? A pipeline that has stopped and one with
  // nothing to do are both silent, so the round says what it can see about
  // its own machinery. Computed here, after the caps are final: the anchor
  // decision reads `dimensionGapsAreDepthOnly`, which is computed after the
  // caps and after the event demotion. (`cappedBy` itself is complete far
  // above this point — every push site sits with the cap block. A later cap
  // added below the demotion would keep an APPROVE that must be capped, so
  // this comment does not license one.)
  //
  // 日本語
  // 仕組み（MECHANISM）は動いているか？ 止まったパイプラインとやることの無いパイプラインはどちらも沈黙するので、ラウンドは自身の
  // 仕組みについて見えることを言う。上限が確定した後のここで計算する: アンカーの判断は `dimensionGapsAreDepthOnly` を読み、それは
  // 上限とイベントの格下げの後に計算される。（`cappedBy` 自体はこの地点よりずっと上で完成している — push する箇所はすべて上限の
  // ブロックにある。格下げより下に後から上限を足すと、上限を課さなければならない APPROVE が残ってしまうので、このコメントは
  // それを許可するものではない。）
  const healthNote = convergence
    ? renderMechanismHealth({
        // Nominally engaged, mechanically not: the floor resolved to
        // critical and Suggestion-level findings posted inline anyway.
        // The REPORTING reading resolved the floor to critical, the
        // enforcement backstop did not, AND a finding the floor would have
        // deferred — a Suggestion, or an axes-pair Critical (#10291) —
        // posted inline because of it. All three, because the sentence
        // asserts all three.
        //
        // The first two hold on EVERY default-config round from 6 on — the
        // readings differ only in folding an absent floor to `auto` — so
        // stopping there accused a Criticals-only round, and an APPROVE
        // round, of a manifestation that had not happened. The gap without
        // a consequence is not a malfunction anyone can act on; the gap
        // WITH one is.
        //
        // The count EXCLUDES deterministic findings, through the same
        // projection `floorEnforcedReroute` reads. Arguing that the code-side
        // reroute never ran (so nothing inline can be ITS carve-out) is true
        // and beside the point: when the enforcement reading is false the
        // model-side posture is the layer in charge, and SKILL Step 6 carries
        // the same carve-out — a `[build]`/`[test]`/`[probe]` finding is
        // pre-confirmed and stays inline at any floor. A fully compliant
        // round that defers every deferrable Suggestion and posts one
        // `[test]` finding would otherwise be accused of a failure that is
        // the posture working as specified.
        //
        // 日本語
        // 名目上は発動しているが、仕組みとしては発動していない: 下限は critical に解決されたのに、Suggestion レベルの指摘がそれでも
        // インラインに投稿された。報告側の読みは下限を critical に解決し、強制の安全網はそうせず、「かつ」下限が先送りしたはずの指摘 —
        // Suggestion、または軸の組を持つ Critical（#10291） — がそのせいでインラインに投稿された。文が 3 つすべてを主張するので、3 つすべて。
        //
        // 最初の 2 つは、ラウンド 6 以降の既定設定のすべてのラウンドで成り立つ — 2 つの読みは無い下限を `auto` に畳み込むかどうかだけが
        // 違う — ので、そこで止めると、Critical だけのラウンドや APPROVE のラウンドを、起きていない現れについて責めてしまった。
        // 帰結の無い差は誰も対処できない故障ではない。帰結の「ある」差がそれである。
        //
        // 件数は、`floorEnforcedReroute` が読むのと同じ射影を通して決定的な指摘を「除外」する。コード側の付け替えは一度も走っていない
        // （だからインラインのものはどれも「その」除外ではありえない）という議論は真だが的外れ: 強制側の読みが false のときはモデル側の
        // 姿勢が責任を持つ層であり、SKILL Step 6 も同じ除外を持つ — `[build]`/`[test]`/`[probe]` の指摘は事前確認済みで、どの下限でも
        // インラインに残る。そうしないと、先送り可能な Suggestion をすべて先送りし `[test]` の指摘を 1 件投稿した完全に準拠したラウンドが、
        // 仕様どおりに働いている姿勢を失敗として責められてしまう。
        postureNotEngaging:
          convergence.criticalFloorKind !== undefined &&
          convergence.floorEnforcementEngaged === false &&
          deferrableFindingsInline(input.draftedComments) > 0,
        // Two consecutive withholds — this round's decision read through the
        // marker's OWN predicate, and the recovered round's recorded anchor.
        //
        // 日本語
        // 2 回連続の保留 — マーカー「自身の」述語を通して読んだこのラウンドの判断と、復元したラウンドの記録されたアンカー。
        anchorChainBroken:
          !planIsFocusedNavigation(input.planPath) &&
          !convergence.prev.anchored &&
          (convergence.prev.round ?? 0) > 0 &&
          anchorFailsClosed(cappedBy, scopeUnproven, dimensionGapsAreDepthOnly),
      })
    : null;
  // Its OWN rank, shed before every other. Sharing the convergence
  // paragraph's rank made the notice name "the convergence observation" for
  // a body whose content at that rank was only this note — a section that
  // never existed. It goes first
  // because its primary reader is the operator, who has the `HEALTH:`
  // terminal line, while the convergence paragraph's recommendations are
  // addressed to the author reading the PR.
  //
  // 日本語
  // 独自の段で、他のすべてより先に落とす。収束の段落の段を共有すると、その段の内容がこの注記だけだった本文で、通知が「収束の
  // 観察」を名指してしまった — 存在しなかったセクションである。これが最初に行くのは、主な読み手が `HEALTH:` の端末行を持つ運用者
  // だからで、一方、収束の段落の推奨は PR を読む作者に向けたものである。
  const healthBlock: Bi[] = healthNote ? [{ ...healthNote, trim: -1 }] : [];
  const convergenceBlock: Bi[] = convergenceNote
    ? [{ ...convergenceNote, trim: 3 }]
    : [];

  // The resumed-run continuity note: the run reused certified work from an
  // interrupted earlier attempt. Disclosed on every verdict — Approve
  // included — and never capping: the recovered agents were re-certified
  // from the harness records and COUNT as reviewed.
  //
  // 日本語
  // 再開された実行の継続性の注記: 実行は中断された以前の試行から認証済みの作業を再利用した。Approve を含むすべての判定で開示し、
  // 決して上限を課さない: 回収したエージェントはハーネスの記録から再認証され、レビュー済みとして「数える」。
  const continuityBlock: Bi[] = recoveredFromPriorAttempt
    ? [
        {
          en: `Resumed run (not a gap): ${recoveredFromPriorAttempt} agent result(s) from the interrupted earlier attempt were re-certified from the harness records and counted as reviewed.`,
          zh: `续跑运行（非缺口）：复用了被中断的前一次尝试的 ${recoveredFromPriorAttempt} 个 agent 结果，均已按 harness 记录重新认证并计入审查。`,
        },
      ]
    : [];

  // Addressed to the human deciding what happens next, not to the model that
  // will fix the findings — which is why it is a body paragraph and not a
  // finding. Built from `approachSignal` rather than re-evaluating the
  // predicate, so the paragraph and the verdict-line clause cannot disagree.
  //
  // 日本語
  // 次に何をするか決める人間に向けたもので、指摘を直すモデルに向けたものではない — だから指摘ではなく本文の段落である。述語を
  // 再評価するのではなく `approachSignal` から作るので、段落と判定行の節が食い違うことはない。
  const approachBlock: Bi[] = approachSignal
    ? [
        {
          en:
            `⚠️ Round ${approachSignal.round}, and the diff has grown ` +
            `${approachSignal.growth.toFixed(1)}x since this review first measured it ` +
            `(${approachSignal.src0} → ${approachSignal.srcDiffLines} source diff lines)` +
            (approachSignal.nonConverged
              ? '; the reverse audit also stopped at its round cap without converging'
              : '') +
            `. The findings below are anchored to the current patch, so they can only say ` +
            `where this approach leaks — never that a different approach would retire all ` +
            `of them at once. Before fixing them, a human should decide whether the shape ` +
            `of the change is still right. Advisory only: this does not affect the verdict, ` +
            `and nothing here is a blocker.`,
          zh:
            `⚠️ 第 ${approachSignal.round} 轮，且自本审查首次测量以来 diff 已增长 ` +
            `${approachSignal.growth.toFixed(1)} 倍（源码 diff 行数 ` +
            `${approachSignal.src0} → ${approachSignal.srcDiffLines}）` +
            (approachSignal.nonConverged
              ? '；反向审计也在轮数上限处停止且未收敛'
              : '') +
            `。下方的发现都锚定在当前这版补丁上，因此它们只能指出这个方案在哪里漏了，` +
            `而无法说明换一个方案就能一次性消除全部问题。在动手修复之前，应由人来判断这次` +
            `改动的整体形态是否仍然正确。仅供参考：本段不影响判定结论，其中也没有任何阻断项。`,
        },
      ]
    : [];

  // 【補足】ここからイベント別に本文を組み立てて返す。REQUEST_CHANGES / APPROVE / COMMENT の 3 分岐で、どの分岐も
  // 同じ形の ComposeReviewResult を返す（部品の並び順と導入文だけが異なる）。
  if (event === 'REQUEST_CHANGES') {
    // Empty body, except the disclosures: every clause whose state holds
    // appears on every event — a confirmed blocker must not squeeze out the
    // trust warning (clause 2), an undecided existing Critical (clause 5),
    // or the unread-scope disclosure (clause 6).
    //
    // 日本語
    // 本文は開示以外は空: 状態が成り立つすべての節はすべてのイベントに現れる — 確認済みのブロッカーが、信頼性の警告（節 2）、未判断の
    // 既存 Critical（節 5）、未読範囲の開示（節 6）を押し出してはならない。
    const parts = [
      ...(coverageOpener ? [coverageOpener] : []),
      ...(contextUnavailable ? [contextUnavailableClause] : []),
      ...approachBlock,
      ...duplicatesBlock,
      ...ledgerDedupBlock,
      ...cannotTellBlock,
      ...notReviewedForBody,
      ...unverifiedTagsBlock,
      ...stopRoundBlock,
      ...deferredBlock,
      ...testPlanBlock,
      ...repositoryContextBlock,
      ...fixAuditShapeBlock,
      ...unlicensedDeferralBlock,
      ...deferredSuggestionsBlock,
      ...convergenceBlock,
      ...healthBlock,
      ...residualRiskBlock,
      ...continuityBlock,
      ...bodyCriticalBlock,
    ];
    // The body composes first: `render` settles `bodyTrim`, and the fields
    // below report what it cost.
    //
    // 日本語
    // 先に本文を組み立てる: `render` が `bodyTrim` を確定させ、下のフィールドがそのコストを報告する。
    const body = render(parts, '\n\n');
    return {
      event,
      body,
      baseEvent,
      cappedBy,
      downgraded,
      downgradedFrom,
      remediation,
      waivedFixes,
      deferredCount: deferredSuggestions.length,
      floorEnforced: reroute.indices,
      floorEnforcedEntries: reroute.entries,
      postedInline,
      postedFresh,
      fixedFindings,
      ...(convergenceNote === undefined
        ? {}
        : { convergence: convergenceNote }),
      ...(recommendations === undefined ? {} : { recommendations }),
      ...(healthNote === null || healthNote === undefined
        ? {}
        : { health: healthNote }),
      bodyTrim,
      lowSignal,
      scopeUnproven,
      dimensionGapsAreDepthOnly,
      approachSignal,
      ...(residualRisk ? { residualRisk } : {}),
    };
  }

  if (event === 'APPROVE') {
    // `notReviewedParts` here is exactly the budget-gap disclosures: every
    // other source of a not-reviewed entry also caps, and a capped run never
    // reaches this branch. They render on the Approve because they are a
    // disclosure, not a defect — hiding "stopped at the tool budget" behind
    // an unqualified LGTM would break the one promise the disclosure channel
    // makes, that it reaches the author mechanically.
    // With posture-deferred Suggestions on record, "No issues found" would be
    // a lie the deferral list two lines down contradicts: the review DID find
    // them — it recorded them and chose, per the posture, not to request them.
    // The carried-ledger dedup disclosure contradicts it the same way: the
    // reviewers derived those candidates; the round set them aside because
    // the PR already carries them.
    //
    // 日本語
    // ここでの `notReviewedParts` はちょうど予算の欠落の開示: 未レビューのエントリの他のすべての発生源は上限も課し、上限を課された
    // 実行はこの分岐に到達しない。それらを Approve で描画するのは欠陥ではなく開示だからである — 「ツールの予算で止まった」を
    // 無条件の LGTM の陰に隠すと、開示の経路が持つ唯一の約束、つまり機械的に作者へ届くということを破ってしまう。
    // 姿勢で先送りした Suggestion が記録にあるとき、「No issues found」は 2 行下の先送り一覧が反証する嘘になる: レビューはそれらを
    // 「見つけた」— 記録し、姿勢に従って要求しないことを選んだ。持ち回り台帳の重複排除の開示も同じように反証する: レビュアーは
    // それらの候補を導出し、ラウンドは PR がすでに持っているので脇に置いた。
    const body = render(
      [
        deferredSuggestionsBlock.length || ledgerDedupBlock.length
          ? {
              keep: 1,
              en: 'No blocking issues. LGTM! ✅',
              zh: '无阻断问题。LGTM！✅',
            }
          : {
              keep: 1,
              en: 'No issues found. LGTM! ✅',
              zh: '未发现问题。LGTM！✅',
            },
        ...ledgerDedupBlock,
        ...notReviewedForBody,
        ...deferredBlock,
        ...testPlanBlock,
        ...repositoryContextBlock,
        ...fixAuditShapeBlock,
        ...unlicensedDeferralBlock,
        ...deferredSuggestionsBlock,
        // Both of these are spread for symmetry with the branches above and
        // cannot actually fire here — the same shape as the convergence
        // invariant this branch already carries. The posture half needs a
        // Suggestion to have posted, which makes the event COMMENT; the
        // anchor half needs a fail-closed scope, which caps the verdict off
        // this branch. Verified by probe (event APPROVE, health block
        // empty). Kept rather than dropped so a later reader adding a check
        // that CAN fire here does not have to rediscover the wiring — and
        // spread ONCE: a second spread printed the clause twice on any round
        // that did reach it.
        //
        // 日本語
        // どちらも上の分岐との対称性のために展開しているだけで、ここでは実際には発火しえない — この分岐がすでに持つ収束の不変条件と同じ
        // 形。姿勢の半分は Suggestion が投稿されていることを必要とし、それはイベントを COMMENT にする。アンカーの半分はフェイルクローズの
        // 範囲を必要とし、それは判定に上限を課してこの分岐から外す。プローブで確認済み（イベント APPROVE、健全性ブロックは空）。落とさず
        // 残すのは、ここで発火「しうる」検査を後で足す読み手が配線を再発見しなくて済むようにするためで — 展開は「1 回」: 2 回目の展開は、
        // 実際にここに到達したラウンドでその節を 2 回出力した。
        ...convergenceBlock,
        ...healthBlock,
        ...continuityBlock,
      ],
      notReviewedParts.length ||
        ledgerDedupBlock.length ||
        deferredBlock.length ||
        testPlanBlock.length ||
        repositoryContextBlock.length ||
        fixAuditShapeBlock.length ||
        deferredSuggestionsBlock.length ||
        // Unreachable today and kept deliberately: an APPROVE is composed
        // from zero findings, which means zero posted comments and zero
        // drafted paths, so neither convergence signal can fire on this
        // branch. It is listed anyway because the separator's job is to
        // know about every block the branch renders — a condition that is
        // right only because another rule makes its input impossible is a
        // trap for whoever changes that other rule.
        //
        // 日本語
        // 今日は到達不能だが意図的に残す: APPROVE は指摘ゼロ件から組み立てられ、それは投稿コメントゼロ件・起草パスゼロ件を意味するので、
        // どちらの収束信号もこの分岐では発火しえない。それでも列挙するのは、区切りの役目は分岐が描画するすべてのブロックを知ることだから
        // — 別の規則が入力を不可能にしているからこそ正しい条件は、その別の規則を変える人にとっての罠である。
        convergenceBlock.length ||
        healthBlock.length ||
        continuityBlock.length
        ? '\n\n'
        : ' ',
    );
    return {
      event,
      body,
      baseEvent,
      cappedBy,
      downgraded,
      downgradedFrom,
      remediation,
      waivedFixes,
      deferredCount: deferredSuggestions.length,
      floorEnforced: reroute.indices,
      floorEnforcedEntries: reroute.entries,
      postedInline,
      postedFresh,
      fixedFindings,
      ...(convergenceNote === undefined
        ? {}
        : { convergence: convergenceNote }),
      ...(recommendations === undefined ? {} : { recommendations }),
      ...(healthNote === null || healthNote === undefined
        ? {}
        : { health: healthNote }),
      bodyTrim,
      lowSignal,
      scopeUnproven,
      dimensionGapsAreDepthOnly,
      approachSignal,
      ...(residualRisk ? { residualRisk } : {}),
    };
  }

  // COMMENT: ordered clause composition — each clause present iff its
  // condition holds, nothing else.
  //
  // 日本語
  // COMMENT: 順序付きの節の組み立て — 各節は条件が成り立つときだけ存在し、それ以外は何も無い。
  const clauses: Bi[] = [];

  // 1. Downgrade sentence (only when a presubmit flag changed the event). （1. 格下げの文 — presubmit のフラグがイベントを変えたときだけ）
  if (downgraded && downgradedFrom) {
    // Disclosed only where the sentence renders — an event that stayed
    // put shows no reasons, so none were "left out" (#9940 review, audit 6).
    //
    // 日本語
    // 開示するのは文が描画される場合だけ — 動かなかったイベントは理由を示さないので、何も「省かれて」いない（#9940 のレビュー、監査 6）。
    if (reasonsLeftOut > 0) {
      remediation.push(
        `downgrade reasons: ${reasonsLeftOut} of ${cappedReasons.length} ` +
          `reason(s) did not fit the body's ` +
          `${DOWNGRADE_REASONS_TOTAL_MAX_CHARS}-character budget for them ` +
          `and were left out — read them in the presubmit report.`,
      );
    }
    // Escaped over the JOIN, once: the reasons render as ONE paragraph and
    // backtick runs pair across the `; `, so a reason that leaves an odd
    // run re-pairs the next reason's opening backtick — a `<` a
    // fragment-local escape reads as span-interior is then live in the
    // posted body, and one `<details>` there folds every later paragraph
    // (the blockers, the disclosures, the footer) away (#9940 review,
    // round 30).
    //
    // The escape's unit is this join; the RENDER's unit is the paragraph
    // it sits in. They agree only while the opener's other clauses carry
    // no backtick — they are static, backtick-free strings today, and
    // `unlicensedDeferralBlock` (the one opener-adjacent clause that has
    // any) is pushed as its own paragraph, which a code span cannot
    // cross. A clause added here WITH a backtick reopens the same hole
    // one level up: escape the assembled paragraph instead.
    //
    // 日本語
    // 連結全体に対して一度だけエスケープする: 理由は「1 つの」段落として描画され、バッククォートの連続は `; ` をまたいで組になるので、
    // 奇数個の連続を残した理由は次の理由の開始バッククォートと組み直してしまう — 断片ごとのエスケープがスパン内部と読んだ `<` が投稿
    // 本文では生きており、そこの `<details>` 1 つで後続のすべての段落（ブロッカー、開示、フッター）が折りたたまれて消える（#9940 の
    // レビュー、ラウンド 30）。
    //
    // エスケープの単位はこの連結で、「描画」の単位はそれが置かれる段落。両者が一致するのは、導入部の他の節がバッククォートを持たない
    // 間だけ — 今日それらは静的でバッククォートの無い文字列であり、`unlicensedDeferralBlock`（導入部に隣接する節で唯一それを持つもの）は
    // コードスパンがまたげない独立した段落として push される。ここにバッククォート「付き」の節を足すと、同じ穴が 1 段上で再び開く:
    // その場合は組み立てた段落をエスケープすること。
    const reasons = escapeTagOpeners(downgradeReasons.join('; '));
    const fromZh = downgradedFrom === 'Approve' ? '批准' : '请求修改';
    clauses.push({
      keep: 1,
      en: `⚠️ Downgraded from ${downgradedFrom} to Comment${reasons ? `: ${reasons}` : ''}.`,
      zh: `⚠️ 已从${fromZh}降级为评论${reasons ? `：${reasons}` : ''}。`,
    });
  }

  // 2. Context-unavailable clause — no later clause may certify "no blockers". （2. コンテキスト取得不可の節 — 後続のどの節も「ブロッカーなし」と認証してはならない）
  if (contextUnavailable) {
    if (coverageOpener) clauses.push(coverageOpener);
    clauses.push(contextUnavailableClause);
  } else {
    // 3. Opener — certifying only when the review can actually certify it.
    // Certification is keyed to whether presubmit PERMITS it, not to
    // whether presubmit changed the event: a Suggestion-only review is
    // already COMMENT, so failing CI or a self-PR flips no event — but a
    // body that certifies "no blockers" over failing CI, or a self-review
    // certifying its own PR, misstates authority all the same.
    //
    // 日本語
    // 3. 導入部 — レビューが実際に認証できる場合にだけ認証する。認証は presubmit がイベントを変えたかどうかではなく、presubmit が
    // それを「許す」かどうかをキーにする: Suggestion だけのレビューはすでに COMMENT なので、CI の失敗や自分の PR はイベントを何も
    // 反転させない — だが CI が失敗している上で「ブロッカーなし」と認証する本文や、自分の PR を自分で認証するセルフレビューは、
    // 同様に権限を誤って述べている。
    const canCertify =
      !downgraded &&
      !downgradeApprove &&
      !downgradeRequestChanges &&
      c === 0 &&
      cannotTell.length === 0 &&
      !hasCoverageGaps &&
      // A missing receipt caps the event but was left out of certification, so a
      // body could open "Reviewed — no blockers." two lines above "nobody read
      // them." Nothing nobody read can be certified blocker-free — and neither
      // can a loop that ended with findings no verifier ever ruled on.
      // A disclosed budget gap is not a blocker, but "Reviewed — no
      // blockers." two lines above "Not explored to full depth" is the
      // opener certifying what the disclosure takes back — the exact
      // shape the comment below forbids. (A gap the caller promoted into
      // `unreviewedDimensions` already denies certification above.)
      //
      // 日本語
      // 受領記録の欠落はイベントに上限を課すが認証からは漏れていたので、本文が「誰もそれらを読まなかった」の 2 行上で
      // 「Reviewed — no blockers.」と始まりえた。誰も読まなかったものをブロッカーなしと認証することはできない — そして、どの検証者も
      // 裁定しなかった指摘を残して終わったループもできない。
      // 開示された予算の欠落はブロッカーではないが、「Not explored to full depth」の 2 行上の「Reviewed — no blockers.」は、開示が
      // 取り消すものを導入部が認証していることになる — 下のコメントが禁じるまさにその形。（呼び出し側が `unreviewedDimensions` に
      // 昇格させた欠落は、すでに上で認証を拒否している。）
      keptBudgetGaps.length === 0 &&
      // An unlicensed deferral withdrew findings from posting without a
      // licence — "no blockers" cannot open a body whose own ⚠️ clause says
      // findings may be under-posted.
      //
      // 日本語
      // 無許可の先送りは許可なしに指摘を投稿から引っ込めた —「ブロッカーなし」で、自身の ⚠️ 節が指摘の投稿漏れの可能性を言う本文を始めることはできない。
      unlicensedDeferral === null &&
      !findingsUnverifiedAtCompose;
    // The opener may not say "Reviewed." over a disclosure set that denies it.
    // #7268's posted body opened exactly that way — "Reviewed. Suggestions are
    // inline." above two sentences disclosing all 49 chunks — and the author's
    // first sentence certified the thing every following one took back. A
    // chunk counts as certified only when an agent read it AND no disclosure
    // names it: the rewritten launches on that run had demonstrably read their
    // chunks, which is why `coveredChunks` alone is not the test. The
    // `coverage` subject is the no-plan/unreadable-transcripts family — there
    // is no chunk universe to count, and what cannot be counted cannot be
    // certified.
    // Any opener starting with "Reviewed" reads as contradicting the
    // "Not reviewed:" clauses below it — announcing the gaps does not fix
    // it, as the first cut of this wording showed (#8811). When disclosures
    // follow, the opener says the review is PARTIAL instead, so the pair
    // reads in one direction; the certifying and the zero-certified openers
    // above keep their exact wording.
    // Every one of these is a sentence that qualifies the verdict, so each
    // carries `keep: 1`. The COMMENT path merges this clause into one
    // paragraph with its neighbours and takes the strongest tag among them —
    // untagged, a merge of only these defaulted to the weakest, and the tail
    // cut spent "Review incomplete — unverified findings disclosed." before
    // it spent a single blocker.
    // The granted stop takes its own opener AHEAD of the whole certifying
    // chain: no review ran, so neither 'Reviewed — no blockers.' nor the
    // bare 'Reviewed.' fallback may open the body — a cleared stop's
    // COMMENT opened exactly that way, two paragraphs above its own 'no
    // review agents ran this round' disclosure. The wording matches
    // `stopRoundBlock`'s frame: this round re-ruled standing findings.
    //
    // 日本語
    // 導入部は、それを否定する開示の上で「Reviewed.」と言ってはならない。#7268 の投稿本文はまさにそう始まった —「Reviewed. Suggestions
    // are inline.」の下に 49 チャンクすべてを開示する 2 文 — そして作者に向けた最初の文が、後続のすべての文が取り消すことを認証して
    // いた。チャンクが認証済みと数えられるのは、エージェントがそれを読み「かつ」どの開示もそれを名指さない場合だけ: その実行での書き
    // 換えられた起動は自分のチャンクを読んだことが示せていたので、`coveredChunks` だけではテストにならない。`coverage` の subject は
    // 計画なし/トランスクリプト読み取り不可の系統 — 数えるべきチャンクの全体集合が無く、数えられないものは認証できない。
    // 「Reviewed」で始まる導入部はどれも、下の「Not reviewed:」節と矛盾して読める — 欠落を告知しても直らないことは、この言い回しの
    // 最初の版が示した（#8811）。開示が続く場合、導入部は代わりにレビューが「部分的」だと言うので、2 つは一方向に読める。上の認証する
    // 導入部と認証ゼロの導入部は正確な言い回しを保つ。
    // これらはどれも判定を修飾する文なので、それぞれ `keep: 1` を持つ。COMMENT の経路はこの節を隣と一つの段落にマージし、その中で
    // 最も強いタグを取る — タグ無しだと、これらだけのマージは最も弱いものが既定になり、末尾の切断はブロッカーを 1 つ使う前に
    // 「Review incomplete — unverified findings disclosed.」を使ってしまった。
    // 付与された停止は、認証の連鎖全体より「前」に独自の導入部を取る: レビューは実行されていないので、「Reviewed — no blockers.」も
    // 裸の「Reviewed.」も本文を始めてはならない — 解消された停止の COMMENT はまさにそう始まり、自身の「no review agents ran this
    // round」の開示の 2 段落上にあった。言い回しは `stopRoundBlock` の枠組みに合わせる: このラウンドは有効な指摘を再裁定した。
    clauses.push(
      stopReRuleGranted
        ? {
            keep: 1,
            en: 'Re-rule of standing findings — no new review ran.',
            zh: '对既有发现的重裁——本轮未运行新的审查。',
          }
        : (coverageOpener ??
            (canCertify
              ? {
                  keep: 1,
                  en: 'Reviewed — no blockers.',
                  zh: '已审查——无阻断问题。',
                }
              : findingsFileUnreadable
                ? {
                    keep: 1,
                    en: 'Review incomplete — findings unavailable.',
                    zh: '审查未完成——发现不可用。',
                  }
                : findingsUnverifiedAtCompose
                  ? {
                      keep: 1,
                      en: 'Review incomplete — unverified findings disclosed.',
                      zh: '审查未完成——未验证的发现已披露。',
                    }
                  : { keep: 1, en: 'Reviewed.', zh: '已审查。' })),
    );
  }

  // 4. Suggestions clause — keyed off the POSTED count, not `s`: an
  //    all-discarded run has nothing inline, and claiming otherwise while
  //    the discarded sentence says the opposite is the round-6 collision
  //    this module exists to kill. (`s` stays right for the event — see
  //    above.)
  //
  // 日本語
  // 4. Suggestion の節 — `s` ではなく「投稿された」件数をキーにする: 全部破棄した実行ではインラインに何も無く、破棄の文が逆を言って
  // いるのにそれを主張するのは、このモジュールが潰すために存在するラウンド 6 の衝突である。（イベントについては `s` が正しいまま —
  // 上を参照。）
  const inlineClause: Bi | undefined =
    suggestionsInline > 0
      ? { keep: 1, ...INLINE_SUGGESTIONS_CLAUSE }
      : undefined;
  if (inlineClause !== undefined) clauses.push(inlineClause);
  if (suggestionsDiscarded > 0) {
    // Self-contained: this lands in the posted body, and "see the terminal
    // output" pointed the PR author at a terminal only the operator has —
    // eight hours of real bot reviews carried that dead reference on five
    // different pull requests.
    //
    // 日本語
    // 自己完結させる: これは投稿本文に入り、「端末出力を参照」は PR 作者を運用者しか持たない端末へ向かわせていた — 実際のボットの
    // レビューで 8 時間分、5 つの別々の PR がその死んだ参照を運んだ。
    clauses.push({
      keep: 1,
      en:
        `${suggestionsDiscarded} Suggestion-level finding(s) could not be ` +
        `anchored to a changed line and were dropped; nothing further to act ` +
        `on here.`,
      zh:
        `${suggestionsDiscarded} 条建议级发现无法锚定到改动行，已丢弃；` +
        `此处无需进一步处理。`,
    });
  }

  // Clauses 1–4 are the verdict: short sentences that read as one opener
  // paragraph. Everything after — unresolved Criticals, disclosures, body
  // blockers — gets a paragraph of its own: #8388's posted body joined all
  // of it with spaces, 31 unresolved entries and seven disclosures in a
  // single unreadable wall.
  //
  // 日本語
  // 節 1〜4 が判定: 1 つの導入段落として読める短い文。その後のすべて — 未解決の Critical、開示、本文のブロッカー — は独立した段落を
  // 得る: #8388 の投稿本文はそれらすべてを空白でつなぎ、未解決のエントリ 31 件と開示 7 件を 1 つの読めない壁にしてしまった。
  const openerCount = clauses.length;

  // 4-. Approach signal — pushed FIRST after the opener count so it becomes a
  //     standalone paragraph rather than being swallowed into the opener's
  //     space-joined run. It is the one clause addressed to a human rather
  //     than to the next round's work list, so it reads before the findings.
  //
  // 日本語
  // 4-. アプローチ信号 — 導入部の件数の後で「最初に」push し、導入部の空白連結に飲み込まれず独立した段落になるようにする。次の
  // ラウンドの作業リストではなく人間に向けた唯一の節なので、指摘より前に読まれる。
  clauses.push(...approachBlock);

  // 4a. Duplicate-dropped Suggestions — built above with the other body
  //     blocks; it renders on every event, RC included.
  //
  // 日本語
  // 4a. 重複として落とした Suggestion — 他の本文ブロックと一緒に上で構築済み。RC を含むすべてのイベントで描画する。
  clauses.push(...duplicatesBlock);

  // 4b. Pre-verify carried-ledger dedup disclosure — same render-on-every-
  //     event rule as 4a, whose posting-layer drop it front-runs.
  //
  // 日本語
  // 4b. 検証前の持ち回り台帳の重複排除の開示 — 4a と同じ「すべてのイベントで描画」の規則。4a の投稿層での除外を先回りするもの。
  clauses.push(...ledgerDedupBlock);

  // 5. Unresolved existing Criticals. （5. 未解決の既存 Critical）
  clauses.push(...cannotTellBlock);

  // 6. Not-reviewed disclosure. （6. 未レビューの開示）
  clauses.push(...notReviewedForBody);

  // 6a. Verification outstanding at loop end — the findings file's surviving
  //     `— [unverified]` tags, machine-read.
  //
  // 日本語
  // 6a. ループ終了時に残っている検証 — 指摘ファイルに残った `— [unverified]` タグを機械的に読んだもの。
  clauses.push(...unverifiedTagsBlock);

  // 6b-. Round-kind disclosure (non-capping) — a decided-stop re-rule says
  //      what kind of round this was, on its own line.
  //
  // 日本語
  // 6b-. ラウンドの種類の開示（上限なし） — 決定済み停止の再裁定が、どんな種類のラウンドだったかを独立した行で言う。
  clauses.push(...stopRoundBlock);

  // 6b. Deferred-checker disclosure (non-capping) — a workflow whose embedded
  //     shell actionlint would lint but we do not yet trust.
  //
  // 日本語
  // 6b. 先送りされたチェッカーの開示（上限なし） — actionlint が lint するはずだが、まだ信頼していない埋め込みシェルを持つワークフロー。
  clauses.push(...deferredBlock);

  // 6c. Test Plan rulings (non-capping) — a claim in the PR description that
  //     the reviewed tree does not bear out.
  //
  // 日本語
  // 6c. Test Plan の裁定（上限なし） — レビューしたツリーが裏付けない、PR の説明中の主張。
  clauses.push(...testPlanBlock);

  // 6d. Repository proof boundaries (non-capping) — dimensions the context
  //     planner recommends disclosing without claiming the code is defective.
  //
  // 日本語
  // 6d. リポジトリの証明の境界（上限なし） — コードに欠陥があると主張せずに開示するよう、コンテキストのプランナーが推奨する観点。
  clauses.push(...repositoryContextBlock);

  // 6d-2. Fix-audit round-shape disclosure (non-capping) — the critical
  //     posture changed what this round fanned out over; the posted record
  //     owns the reduction.
  //
  // 日本語
  // 6d-2. fix-audit ラウンドの形の開示（上限なし） — critical の姿勢がこのラウンドのファンアウト対象を変えた。投稿される記録がその縮小を引き受ける。
  clauses.push(...fixAuditShapeBlock);

  // 6e. Convergence-posture deferrals — the licence disclosure (capping)
  //     precedes the list (non-capping).
  //
  // 日本語
  // 6e. 収束姿勢による先送り — 許可の開示（上限あり）が一覧（上限なし）より前に来る。
  clauses.push(...unlicensedDeferralBlock);
  clauses.push(...deferredSuggestionsBlock);

  // 6f. Convergence observation (non-capping) — is this loop settling, and if
  //     not, what shape is it. About the review HISTORY, not the diff.
  //
  // 日本語
  // 6f. 収束の観察（上限なし） — このループは収束しつつあるか、そうでなければどんな形か。差分ではなくレビューの「履歴」について。
  clauses.push(...convergenceBlock);
  clauses.push(...healthBlock);

  // 6g. Persistently-critical residual-risk advisory (non-capping, advisory
  //     only) — the exit for a loop the observation above has run out of
  //     postures to suggest. It follows the observation because it answers
  //     the question the observation leaves open.
  //
  // 日本語
  // 6g. 持続的に critical な残留リスクの助言（上限なし、助言のみ） — 上の観察が提案できる姿勢を使い果たしたループの出口。観察が
  // 残した問いに答えるので、観察の後に置く。
  clauses.push(...residualRiskBlock);

  // 6h. Resumed-run continuity (non-capping) — reused work that COUNTS as
  //     reviewed, disclosed so the author knows two attempts fed this verdict.
  //
  // 日本語
  // 6h. 再開された実行の継続性（上限なし） — レビュー済みとして「数える」再利用した作業。2 回の試行がこの判定に寄与したことを作者が分かるよう開示する。
  clauses.push(...continuityBlock);

  // 7. Body Criticals — on a COMMENT that stands where a REQUEST_CHANGES
  //    would have been. The body copy is the ONLY copy of an unanchorable
  //    blocker, and softening the event must never erase it.
  //
  //    DERIVED, not enumerated. The condition was a list of the two
  //    softening flags known when it was written — the presubmit carve-out
  //    and `criticalsUnverified` — and a third path shipped past it: the
  //    findings-file `— [unverified]` tag softens a Request changes at the
  //    event line above while setting NEITHER flag, so a run whose coverage
  //    was proven posted a 239-character body carrying the opener and the
  //    tag disclosure and no blocker at all. `baseEvent` is the row before
  //    every cap and downgrade, so this comparison asks the question the
  //    clause is actually about, and answers it for softening paths that do
  //    not exist yet.
  //
  // 日本語
  // 7. 本文 Critical — REQUEST_CHANGES のはずだった場所に立つ COMMENT で。本文の写しはアンカーできないブロッカーの「唯一の」写しで
  // あり、イベントを緩めてもそれを消してはならない。
  //
  // 列挙ではなく「導出」する。条件は以前、書かれた時点で知られていた 2 つの緩和フラグ — presubmit の除外と `criticalsUnverified` —
  // のリストで、3 つ目の経路がそれをすり抜けて出荷された: 指摘ファイルの `— [unverified]` タグは上のイベント行で Request changes を
  // 緩めるが、どちらのフラグも立てないので、カバレッジが証明された実行が、導入部とタグの開示だけを持ちブロッカーを一切持たない
  // 239 文字の本文を投稿した。`baseEvent` はすべての上限と格下げの前の行なので、この比較は節が本当に問うている問いを問い、まだ
  // 存在しない緩和経路についても答える。
  if (baseEvent === 'REQUEST_CHANGES' && event === 'COMMENT') {
    clauses.push(...bodyCriticalBlock);
  }

  const openerParts = clauses.slice(0, openerCount);
  const paragraphsWith = (opener: Bi[]): Bi[] => [
    ...(opener.length > 0
      ? [
          {
            // The merge is a rendering detail; it must not launder away the
            // retention the merged clauses carry. Take the strongest (the
            // lowest `keep`) — a downgrade disclosure merged into an opener
            // is still a sentence that qualifies the verdict, and defaulting
            // it to 3 made it the FIRST thing the tail cut spent. No `trim`
            // rank rides here: an opener clause never carries one, and
            // inheriting one would drop untagged text with it.
            //
            // 日本語
            // マージは描画上の細部であり、マージされた節が持つ保持の強さを洗い流してはならない。最も強いもの（最小の `keep`）を取る —
            // 導入部にマージされた格下げの開示も判定を修飾する文であり、既定の 3 にすると末尾の切断が「最初」に使うものになった。ここには
            // `trim` 段は乗らない: 導入部の節は決してそれを持たず、継承するとタグ無しのテキストも一緒に落としてしまう。
            keep: opener.reduce(
              (lowest, c) => Math.min(lowest, c.keep ?? 3),
              3,
            ),
            en: opener.map((c) => c.en).join(' '),
            zh: opener.map((c) => c.zh).join(' '),
          },
        ]
      : []),
    ...clauses.slice(openerCount),
  ];
  // Critical-only consumers use a body-leading marker. This must happen after
  // rendering because budget notices can otherwise precede the marked details.
  //
  // 日本語
  // Critical だけを見る利用側は、本文の先頭のマーカーを使う。描画の後でなければならない。そうしないと予算の通知が印付きの
  // 詳細より前に来てしまうからである。
  const finish = (rendered: string): string =>
    attribution &&
    event === 'COMMENT' &&
    (bodyCriticalBlock.length > 0 || cannotTellBlock.length > 0) &&
    !rendered.startsWith(CRITICAL_PREFIX)
      ? `${CRITICAL_PREFIX} Blocking finding(s) follow.\n\n${rendered}`
      : rendered;
  // ONE render, two bodies. The inline-Suggestions clause renders as a run
  // of a placeholder character of the clause's exact length (per
  // language), so every budget decision — the fold, the trimmed ranks,
  // the last-resort cut — is made once, on one string, and the two bodies
  // differ by the clause alone. A second render of the shorter variant
  // landed on a different rung at a knife-edge budget (the variant kept
  // the fold or the deferral list the body dropped) while `bodyTrim`, the
  // verdict line and `remediation` described the body — and pushed its
  // trim disclosures twice (#9940 review, audit 4). The placeholder is a
  // private-use character absent from every part and the footer; when
  // none is free the variant is not offered.
  //
  // 日本語
  // 描画は 1 回、本文は 2 つ。インライン Suggestion の節は、節の正確な長さ（言語ごと）のプレースホルダー文字の連続として描画する
  // ので、予算に関するすべての判断 — 折りたたみ、切り詰める段、最終手段の切断 — は 1 つの文字列に対して一度だけ行われ、2 つの
  // 本文はその節だけが異なる。短い方の変種を 2 回目に描画すると、ぎりぎりの予算で別の段に着地し（変種は本文が落とした折りたたみや
  // 先送り一覧を保った）、一方で `bodyTrim`・判定行・`remediation` は本文の方を説明し — しかも切り詰めの開示を 2 回 push した
  // （#9940 のレビュー、監査 4）。プレースホルダーはどの部品にもフッターにも無い私用領域の文字で、空きが無ければ変種は提供しない。
  const sentinel =
    inlineClause !== undefined && openerParts.includes(inlineClause)
      ? placeholderPair(
          `${clauses.map((c) => `${c.en}${c.zh}`).join('')}${footer}`,
        )
      : undefined;
  const renderParts =
    sentinel === undefined
      ? openerParts
      : openerParts.map((c) =>
          c === inlineClause
            ? {
                ...c,
                en: sentinel.en.repeat(c.en.length),
                zh: sentinel.zh.repeat(c.zh.length),
              }
            : c,
        );
  const rendered = render(paragraphsWith(renderParts), '\n\n');
  const visibleBody = finish(
    sentinel === undefined
      ? rendered
      : restoreClause(rendered, sentinel, inlineClause!),
  );
  const bodyWithoutInlineClause =
    sentinel === undefined ? undefined : finish(dropClause(rendered, sentinel));
  return {
    event,
    body: visibleBody,
    baseEvent,
    cappedBy,
    downgraded,
    downgradedFrom,
    remediation,
    waivedFixes,
    deferredCount: deferredSuggestions.length,
    floorEnforced: reroute.indices,
    floorEnforcedEntries: reroute.entries,
    ...(bodyWithoutInlineClause === undefined
      ? {}
      : { bodyWithoutInlineClause }),
    postedInline,
    postedFresh,
    fixedFindings,
    ...(convergenceNote === undefined ? {} : { convergence: convergenceNote }),
    ...(recommendations === undefined ? {} : { recommendations }),
    ...(healthNote === null || healthNote === undefined
      ? {}
      : { health: healthNote }),
    bodyTrim,
    lowSignal,
    scopeUnproven,
    dimensionGapsAreDepthOnly,
    approachSignal,
    ...(residualRisk ? { residualRisk } : {}),
  };
}

/**
 * The public subject for an agent-derived disclosure label. A `chunk N`
 * label stays bare — the chunk collapse translates it into the author's
 * units. Any other label is usually a parsed codename (`agent security`,
 * `agent reverse-audit (round 2)` — coverage's `label()` prefers the
 * identity line), falling back to the truncated first line of a launch
 * prompt: prose. The quoting serves both: prose rendered bare reads as a
 * claim about the PR itself — #8811's posted body carried "Not reviewed:
 * This PR narrows the daemon-marker check from a truthy tes..." — and
 * quoted, either shape reads as a name. Short codename labels pass
 * `compressSummary`'s cap untouched. The INTERNAL subject stays the
 * unquoted label: the dedup and certification checks key on it.
 *
 * 日本語
 * エージェント由来の開示ラベルの公開用の対象。`chunk N` のラベルは裸のまま — チャンクの潰しがそれを作者の単位に変換する。
 * それ以外のラベルは通常パースしたコードネーム（`agent security`、`agent reverse-audit (round 2)` — coverage の `label()` は
 * 識別行を優先する）で、なければ起動プロンプトの 1 行目を切り詰めたもの、つまり散文。引用符で囲むのは両方のため: 裸で描画した
 * 散文は PR 自体についての主張に読める — #8811 の投稿本文は「Not reviewed: This PR narrows the daemon-marker check from a truthy
 * tes...」を運んだ — が、引用符で囲めばどちらの形も名前として読める。短いコードネームのラベルは `compressSummary` の上限に
 * 触れずに通る。「内部」の subject は引用符無しのラベルのまま: 重複排除と認証の検査がそれをキーにする。
 */
function publicAgentSubject(label: string): string | undefined {
  return /^chunk \d+$/.test(label)
    ? undefined
    : mdField(JSON.stringify(compressSummary(label.replace(/[`\r\n]+/g, ' '))));
}

/**
 * Does this plan carry the chunk? True when there is no plan to ask — with no
 * chunk table nothing can be called foreign to it, and the callers keep the
 * counting fallback they always had.
 *
 * 日本語
 * この計画はそのチャンクを持っているか？ 問い合わせる計画が無いときは true — チャンク表が無ければ何もそれにとって異質とは
 * 言えず、呼び出し側は従来どおりの数えるフォールバックを保つ。
 */
function planCarries(
  id: number,
  planned: ReadonlyArray<{ id: number }>,
): boolean {
  return planned.length === 0 || planned.some((p) => p.id === id);
}

/**
 * How the posted body names records whose chunk id the plan does not carry.
 *
 * Counted by CHUNK, because that is what is known: disclosures are kept one
 * per subject, so three records that all claim `chunk 9` arrive as one. The
 * count lives in the phrase itself — the `(×N)` suffix the named subjects
 * take reads wrong after "an agent".
 *
 * 日本語
 * 計画が持たないチャンク id を持つ記録を、投稿本文がどう名指すか。
 *
 * 分かっているのはチャンクなので、チャンク「単位」で数える: 開示は対象ごとに 1 つに保たれるので、どれも `chunk 9` を主張する
 * 3 つの記録は 1 つとして届く。件数は句自体に入る — 名指された対象が取る `(×N)` 接尾辞は「an agent」の後では不自然に読める。
 */
function unplannedChunkAgents(chunks: number): { en: string; zh: string } {
  return chunks === 1
    ? {
        en: 'an agent launched for a chunk this plan does not carry',
        zh: '一个被指派到当前 plan 中不存在的 chunk 的 agent',
      }
    : {
        en: `agents launched for ${chunks} chunks this plan does not carry`,
        zh: `被指派到当前 plan 中不存在的 ${chunks} 个 chunk 的 agent`,
      };
}

/**
 * A set of unreviewed chunk ids, said in the PR author's units.
 *
 * `chunk 28` is the run's own bookkeeping: the id selects a rebuild command
 * on stderr, and nothing on the PR page maps it to code. #7268's posted body
 * was two sentences enumerating all 49 of them — unsorted, because the first
 * group rode transcript order — and the one fact they carried (nothing was
 * certified) is the opener's job, not an enumeration's. The author's units
 * are their files and, at the limit, the diff itself, so the ids collapse to
 * whichever of those fits:
 *
 * - every planned chunk → `the entire diff`;
 * - a gap whose files are known and few → the files, named;
 * - anything wider (or a plan whose chunks carry no files) → a count against
 *   the plan's total.
 *
 * The ids never render. They stay in the structural entries — the caps, the
 * caller-echo dedup and the certification test all key on `chunk <id>` — and
 * in the stderr remediation, where the id is the selector a reader can act
 * on. `plural` is the phrase's grammatical number, for the one caller whose
 * sentence carries a pronoun; `phraseZh` is the same phrase for the Chinese
 * half of a bilingual body.
 *
 * 日本語
 * 未レビューのチャンク id の集合を、PR 作者の単位で言う。
 *
 * `chunk 28` は実行自身の帳簿: id は stderr 上の再構築コマンドを選ぶもので、PR ページ上の何もそれをコードに対応付けない。
 * #7268 の投稿本文は 49 個すべてを列挙する 2 文で — 最初のグループがトランスクリプト順だったので並べ替えもされず — それらが
 * 運んだ唯一の事実（何も認証されなかった）は導入部の仕事であって列挙の仕事ではない。作者の単位はファイルであり、極限では差分
 * そのものなので、id はそのどちらか合う方に潰す:
 * - 計画のすべてのチャンク → `the entire diff`。
 * - ファイルが分かっていて少ない欠落 → それらのファイルを名指す。
 * - それより広いもの（またはチャンクがファイルを持たない計画） → 計画の総数に対する件数。
 *
 * id は決して描画されない。それらは構造化されたエントリ — 上限・呼び出し側エコーの重複排除・認証テストはすべて `chunk <id>` を
 * キーにする — と、id が読み手が対処に使えるセレクタである stderr の修復方法に残る。`plural` は句の文法上の数で、文が代名詞を
 * 持つ一つの呼び出し側のためのもの。`phraseZh` は二言語本文の中国語の半分のための同じ句。
 */
export function describeChunkGap(
  ids: readonly number[],
  planned: ReadonlyArray<{ id: number; files: string[] }>,
): { phrase: string; phraseZh: string; plural: boolean } {
  const uniq = [...new Set(ids)].sort((a, b) => a - b);
  const inGap = new Set(uniq);
  if (planned.length > 0 && planned.every((p) => inGap.has(p.id))) {
    return { phrase: 'the entire diff', phraseZh: '整个 diff', plural: false };
  }
  // The union of the gap's files, in plan order. One unknown chunk poisons
  // the list: naming three files over a gap that also covers a fourth,
  // unnameable one would tell the author the rest of their diff was read.
  //
  // 日本語
  // 欠落のファイルの和集合を、計画の順序で。不明なチャンクが 1 つあるとリストは無効になる: 名指せない 4 つ目もカバーする欠落の上で
  // 3 つのファイルを名指すと、差分の残りは読まれたと作者に伝えてしまうからである。
  const byId = new Map(planned.map((p) => [p.id, p.files]));
  const files: string[] = [];
  let allKnown = planned.length > 0;
  for (const id of uniq) {
    const f = byId.get(id) ?? [];
    if (f.length === 0) allKnown = false;
    for (const p of f) {
      if (!files.includes(p)) files.push(p);
    }
  }
  if (allKnown && files.length <= 4) {
    // Filenames are PR-controlled — git permits `<!--` in a path — so they
    // ride mdField like every other body surface rendering one.
    //
    // 日本語
    // ファイル名は PR が制御できる — git はパスに `<!--` を許す — ので、それを描画する他のすべての本文の面と同様に mdField を通す。
    const named = files.map((f) => mdField(f));
    return {
      phrase: `the diff ${uniq.length === 1 ? 'section' : 'sections'} covering ${named.join(', ')}`,
      phraseZh: `涉及 ${named.join('、')} 的 diff 片段`,
      plural: uniq.length > 1,
    };
  }
  return {
    phrase:
      planned.length > 0
        ? `${uniq.length} of the diff's ${planned.length} sections`
        : `${uniq.length} ${uniq.length === 1 ? 'section' : 'sections'} of the diff`,
    phraseZh:
      planned.length > 0
        ? `diff ${planned.length} 个片段中的 ${uniq.length} 个`
        : `diff 中的 ${uniq.length} 个片段`,
    plural: uniq.length > 1,
  };
}

/**
 * One body fragment, in the two languages a posted body can carry.
 *
 * `zh` renders only when `bilingualFromPlan` says the PR author writes
 * Chinese; a fragment with no deterministic translation — a model-written
 * finding, a caller echo, an interpolated error — carries the same text in
 * both, and the Chinese section quotes it as it is.
 *
 * 日本語
 * 本文の 1 断片を、投稿本文が持ちうる 2 つの言語で。
 *
 * `zh` は、`bilingualFromPlan` が PR 作者が中国語で書くと言う場合にだけ描画される。決定的な翻訳の無い断片 — モデルが書いた指摘、
 * 呼び出し側のエコー、埋め込まれたエラー — は両方に同じテキストを持ち、中国語のセクションはそれをそのまま引用する。
 * 【補足】keep は「最終手段の切断」で守られる優先度（小さいほど守られる）、trim は「段階的な切り詰め」で落とされる順（小さいほど
 * 先に落ちる、undefined は決して落ちない）。名前は似ているが逆向きの別の軸。
 */
interface Bi {
  en: string;
  zh: string;
  /**
   * Where this part sits when the LAST-RESORT truncation runs — lower is
   * earlier in the concatenation, and the cut takes the tail, so lower is
   * protected. Untagged is last (3). The order is a policy too: the short
   * sentences that qualify the verdict (1), then this round's body
   * Criticals — the only copy of an unanchorable blocker (2), then
   * everything else un-trimmable, which is prose the author already
   * received in an earlier round. Positional order alone encoded the
   * inverse: body Criticals are spread last on both composing paths, so
   * they were the first content the cut spent.
   *
   * 日本語
   * 「最終手段」の切断が走るときにこの部品が置かれる位置 — 小さいほど連結の前にあり、切断は末尾を取るので小さいほど守られる。
   * タグ無しは最後（3）。この順序も方針である: 判定を修飾する短い文（1）、次にこのラウンドの本文 Critical — アンカーできない
   * ブロッカーの唯一の写し（2）、次にその他の切り詰められないもの全部で、それは作者が以前のラウンドですでに受け取った散文。
   * 位置の順序だけではその逆を符号化していた: 本文 Critical はどちらの組み立て経路でも最後に展開されるので、切断が最初に使う内容だった。
   */
  keep?: number;
  /**
   * How readily this part yields when the composed body would exceed
   * GitHub's limit — LOWER goes first, absent never goes. The order is a
   * policy, not a convenience: a body that cannot post loses its blockers,
   * so the order runs by what a dropped block costs its reader: the
   * operator-facing mechanism-health note (trim rank -1), then the
   * persistently-critical advisory (trim rank 0 — the maintainer has it
   * whole on the terminal line and in the composed JSON), then the display
   * of findings the review deliberately did NOT request (the deferral list,
   * trim rank 1, kept whole in the findings artifact), then the
   * carried-ledger dedup disclosure (trim rank 1.5, kept whole in the dedup
   * report on disk), then the disclosures
   * of what went unreviewed (trim rank 2, which have no other durable
   * copy), and the convergence observation last (trim rank 3 — see its own
   * block for why the cheapest paragraph is shed last). The blockers, the
   * caps, and the sentences that qualify the verdict never yield at all.
   *
   * `keep` above is a DIFFERENT axis; a number here is a `trim` rank.
   *
   * 日本語
   * 組み立てた本文が GitHub の上限を超えそうなとき、この部品がどれだけ譲りやすいか — 小さいほど先に行き、無いものは決して行かない。
   * 順序は便宜ではなく方針である: 投稿できない本文はブロッカーを失うので、順序は落としたブロックが読み手に負わせるコストで決まる:
   * 運用者向けの仕組みの健全性の注記（段 -1）、次に持続的 critical の助言（段 0 — メンテナーは端末の行と組み立てた JSON でそれを
   * 丸ごと持つ）、次にレビューが意図的に要求「しなかった」指摘の表示（先送り一覧、段 1、findings 成果物に丸ごと保持）、次に持ち回り
   * 台帳の重複排除の開示（段 1.5、ディスク上の重複排除レポートに丸ごと保持）、次に未レビューの開示（段 2、他に永続的な写しが無い）、
   * そして収束の観察が最後（段 3 — 最も安い段落を最後に落とす理由はそのブロックを参照）。ブロッカー、上限、判定を修飾する文は
   * 決して譲らない。
   *
   * 上の `keep` は「別の」軸で、ここでの数は `trim` の段である。
   */
  trim?: number;
}

/** The production reader: one `gh pr view` for the description body. （本番用の読み取り関数: 説明本文のために `gh pr view` を 1 回呼ぶ） */
const fetchPrBodyViaGh: PrBodyFetcher = (ownerRepo, prNumber) => {
  const json = gh(
    'pr',
    'view',
    prNumber,
    '--repo',
    ownerRepo,
    '--json',
    'body',
  );
  return (JSON.parse(json) as { body?: string }).body ?? '';
};

// 【補足】計画の repositoryContext が「未検証」とする証明の境界（観点）を、上限を課さない開示文の配列として返す。
export function repositoryContextGate(planPath: string): string[] {
  let plan: RosterPlan;
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8')) as RosterPlan;
  } catch {
    // An unreadable plan has nothing to disclose; the coverage gate owns plan
    // validity and already fails closed on it.
    //
    // 日本語
    // 読めない計画には開示するものが無い。計画の妥当性はカバレッジゲートの担当で、すでにそこでフェイルクローズしている。
    return [];
  }
  // A PRESENT-but-invalid context is a corrupted plan, and every consumer of
  // this field fails closed on one — coverage throws, the roster throws; the
  // disclosure cannot be the one place that silently shrugs.
  //
  // 日本語
  // 存在するが無効なコンテキストは壊れた計画であり、このフィールドのすべての利用側はそれでフェイルクローズする — coverage も
  // ロスターも例外を投げる。開示だけが黙ってやり過ごす唯一の場所であってはならない。
  const context = repositoryContextOf(plan);
  const dimensions = context?.unverifiedDimensions ?? [];
  // The same cap discipline testPlanGate applies: unbounded entries joined
  // into one disclosure drown the verdict they ride on — and at the schema
  // bounds (256 x 512 chars) the paragraph outruns the review body's own
  // budget before any other content gets a word in.
  //
  // 日本語
  // testPlanGate が適用するのと同じ上限の規律: 一つの開示に連結された上限の無いエントリは、それが乗る判定を埋もれさせる — そして
  // スキーマの上限（256 x 512 文字）では、他の内容が一言も入る前に、段落がレビュー本文自身の予算を超えてしまう。
  const MAX_DIMENSIONS = 5;
  const disclosed = dimensions
    .slice(0, MAX_DIMENSIONS)
    .map(
      (dimension) =>
        `${mdField(dimension)} — the repository context marks this proof boundary as unverified`,
    );
  if (dimensions.length > MAX_DIMENSIONS) {
    disclosed.push(`and ${dimensions.length - MAX_DIMENSIONS} more`);
  }
  return disclosed;
}

/**
 * Read the script-lint report the orchestrator wrote and turn it into verdict
 * inputs, deterministically. Returns the pre-confirmed `[lint]` Criticals (a
 * finding on a changed line, above cosmetic `style`) and the unreviewed-scope
 * entries (a checker not installed or crashed, or — owed but absent — a report
 * the run never produced). The path is DERIVED from the plan, never taken from
 * the model's input JSON, and the plan itself decides whether the lint was owed:
 * this is what takes the model out of both the block decision and the proof it ran.
 *
 * 日本語
 * オーケストレーターが書いた script-lint のレポートを読み、決定的に判定の入力へ変換する。事前確認済みの `[lint]` Critical（変更
 * された行上の、見た目だけの `style` より上の指摘）と、未レビュー範囲のエントリ（チェッカーが未インストール・クラッシュ、または —
 * 必要なのに存在しない — 実行が生成しなかったレポート）を返す。パスはモデルの入力 JSON から取るのではなく計画から「導出」し、
 * lint が必要だったかどうかも計画自身が決める: これがブロックの判断とそれが実行された証明の両方からモデルを外すものである。
 * 【注意: 実装との差異】この JSDoc は直後の withoutGateReposts() ではなく、下方の scriptLintGate() を説明している（間に別の宣言と
 * JSDoc が挟まって位置がずれている）。
 */
/**
 * The model's own body Criticals, minus any that RE-POST a claim this
 * round's script-lint gate regenerates anyway.
 *
 * Putting the gate's Criticals into the carried work-list (#9526) is what
 * made this necessary: from that round on, SKILL Step 6's still-standing
 * rule tells the model to re-post the entry under its original id, while
 * `composeReviewBody` re-derives the same Critical from the report — so one
 * blocker rendered twice, `buildLedger` minted a second id beside the
 * carried one because the regenerated copy claims none, and the pair
 * compounded every round: `[R1-1]`, `[R1-1, R2-1]`, `[R1-1, R2-1, R3-1]`
 * for a single lint finding, inflating the residual-risk count and the
 * marker's byte budget with it.
 *
 * The GATE's copy is the one kept, not the model's. The gate re-derives it
 * from a report bound to this diff's hash, so the re-post is structurally
 * redundant — and the model's copy is untrusted prose that `[lint]` does
 * not exempt from verification (`DETERMINISTIC_TAG_RE` covers `[build]`,
 * `[test]` and `[probe]` only), so keeping THAT one instead pulled the
 * unverified-blocker cap on every round a pipeline-proven blocker stood.
 * The id chain is not preserved for these entries, deliberately: a gate
 * finding is regenerated from the report every round, and what the next
 * round needs from the work-list is that a Critical stood, not which id it
 * stood under.
 *
 * The carried id is stripped through the ledger's OWN readback — a second
 * spelling of that is the drift class `lib/ledger.ts`'s header exists to
 * prevent — and what is matched is the gate line's LOCATOR, the
 * `` `path`:line CODE `` it opens with, not the whole rendered string. A
 * re-post is model-written prose: it carries the entry forward but is not
 * required to reproduce the message byte for byte, and an exact-match rule
 * silently stopped deduping the moment the wording drifted — which is the
 * common case, not the edge. Two findings sharing a path, a line AND a
 * checker code are the same finding.
 *
 * 日本語
 * モデル自身の本文 Critical から、このラウンドの script-lint ゲートがどのみち再生成するクレームを「再投稿」したものを除いたもの。
 *
 * ゲートの Critical を持ち回る作業リストに入れたこと（#9526）が、これを必要にした: そのラウンド以降、SKILL Step 6 の
 * still-standing 規則はモデルにエントリを元の id で再投稿するよう指示する一方、`composeReviewBody` は同じ Critical をレポートから
 * 再導出する — だから 1 つのブロッカーが 2 回描画され、再生成した写しは id を主張しないので `buildLedger` は持ち回り id の横に 2 つ目の
 * id を発行し、その組は毎ラウンド積み重なった: 1 つの lint 指摘について `[R1-1]`、`[R1-1, R2-1]`、`[R1-1, R2-1, R3-1]` となり、
 * 残留リスクの件数とマーカーのバイト予算もそれと一緒に膨らんだ。
 *
 * 残すのはモデルのものではなく「ゲート」の写し。ゲートはこの差分のハッシュに結び付いたレポートからそれを再導出するので、再投稿は
 * 構造上冗長である — そしてモデルの写しは、`[lint]` が検証から免除しない信頼できない散文（`DETERMINISTIC_TAG_RE` がカバーするのは
 * `[build]`、`[test]`、`[probe]` だけ）なので、そちらを残すと、パイプラインが証明したブロッカーが有効なラウンドで毎回、未検証
 * ブロッカーの上限を引き込んでしまった。これらのエントリについて id の連鎖は意図的に保たない: ゲートの指摘は毎ラウンドレポートから
 * 再生成され、次のラウンドが作業リストに必要とするのは Critical が有効だったことであって、どの id の下で有効だったかではない。
 *
 * 持ち回り id は台帳「自身の」読み戻しを通して除去する — その 2 つ目の綴りは `lib/ledger.ts` のヘッダーが防ぐために存在する
 * 「ずれ」の類 — そして照合するのは、描画済みの文字列全体ではなく、ゲートの行の「位置（LOCATOR）」、つまり先頭の
 * `` `path`:line CODE ``。再投稿はモデルが書いた散文で、エントリを持ち越すがメッセージをバイト単位で再現することまでは要求され
 * ず、完全一致の規則は言い回しがずれた瞬間に黙って重複排除をやめた — それは端のケースではなく普通のケースである。パス・行・
 * チェッカーのコードを共有する 2 つの指摘は同じ指摘である。
 */
export function withoutGateReposts(
  ownBodyCriticals: readonly string[],
  gateCriticals: readonly string[],
): string[] {
  const regenerated = new Set(gateCriticals.map(claimLocator).filter((k) => k));
  if (regenerated.size === 0) return [...ownBodyCriticals];
  return ownBodyCriticals.filter((c) => !regenerated.has(claimLocator(c)));
}

/**
 * A structurally valid script-lint report: a plain-object root, and every
 * list field (`checked` / `skipped` / `errored` / `deferred`, plus the
 * nested `checked[].findings`) either absent/nullish or an array of plain
 * objects. The gate's loops dereference entries and iterate fields without
 * per-shape guards, so anything outside this contract is a TypeError, not
 * a report.
 *
 * 日本語
 * 構造的に妥当な script-lint レポート: プレーンオブジェクトのルートで、すべてのリストフィールド（`checked` / `skipped` /
 * `errored` / `deferred` と、入れ子の `checked[].findings`）が、無い/nullish かプレーンオブジェクトの配列。ゲートのループは
 * 形ごとのガード無しにエントリを参照しフィールドを反復するので、この約束の外のものはレポートではなく TypeError になる。
 */
function structurallyValidReport(report: unknown): boolean {
  const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isPlainObject(report)) return false;
  for (const key of ['checked', 'skipped', 'errored', 'deferred'] as const) {
    const v = report[key];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v) || v.some((e) => !isPlainObject(e))) return false;
  }
  for (const c of (report['checked'] ?? []) as Array<Record<string, unknown>>) {
    const f = c['findings'];
    if (f === undefined || f === null) continue;
    if (!Array.isArray(f) || f.some((e) => !isPlainObject(e))) return false;
  }
  return true;
}

// 【補足】決定的な script-lint ゲート本体（上方に取り残された JSDoc の説明を参照）。戻り値は、本文 Critical に加える `[lint]`
// 指摘（criticals）、上限を課す未レビュー範囲（unreviewed）、上限を課さない二言語の開示（disclosed）。
export function scriptLintGate(
  planPath: string,
  // 再アンカー手順の再計算用の差分（PR #16001 のレビュー）: ラウンドが移動した HEAD で lint を再計算したとき、レポートは「その」差分に
  // 結び付くので、鮮度チェックは計画が取り込んだ差分の代わりにそれをハッシュしなければならない — さもないと再計算したレポートが
  // 古いと読まれ、ゲートは修正済みのものと一緒にまだ有効な指摘も落としてしまう。通常のラウンドでは存在せず、そこでは計画の差分が
  // 基準のまま。
  /** The re-anchor protocol's refresh diff (PR #16001 review): when the round
   *  recomputed the lint at a moved head, the report binds to THAT diff, and
   *  the freshness check must hash it instead of the plan's captured diff —
   *  otherwise the refreshed report reads as stale and the gate drops the
   *  still-standing findings along with the fixed ones. Absent on every
   *  ordinary round; the plan's diff stays the basis there. */
  lintDiffPath?: unknown,
): {
  criticals: string[];
  unreviewed: string[];
  disclosed: Array<{ en: string; zh: string }>;
} {
  const criticals: string[] = [];
  const unreviewed: string[] = [];
  // Disclosed-but-NOT-capping: a `deferred` checker (actionlint) is a known tool
  // limitation, not a finding and not an unrun-checker gap — the reader is told a
  // workflow's embedded shell was not linted, but the verdict is not capped on it.
  // Bilingual, unlike the capping lists: these strings are machine-built from the
  // report (no model prose), so the body's Chinese half can carry a real
  // translation instead of the English line verbatim.
  //
  // 日本語
  // 開示するが上限は課さない: `deferred` のチェッカー（actionlint）は既知のツールの制限であり、指摘でも未実行チェッカーの欠落でも
  // ない — 読み手にはワークフローの埋め込みシェルが lint されなかったと伝えるが、判定にはそれで上限を課さない。上限を課す一覧と違い
  // 二言語: これらの文字列はレポートから機械的に作られる（モデルの散文は無い）ので、本文の中国語の半分は英語の行をそのまま
  // 載せる代わりに本物の翻訳を持てる。
  const disclosed: Array<{ en: string; zh: string }> = [];
  let plan: {
    prNumber?: unknown;
    files?: unknown;
    diffPathAbsolute?: unknown;
  };
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    // Fail CLOSED, like every other gate path: an unreadable plan means we cannot
    // tell whether the lint was owed, and "cannot tell" must not open the gate.
    //
    // 日本語
    // 他のすべてのゲートの経路と同様にフェイルクローズ: 計画が読めないということは lint が必要だったか分からないということで、
    // 「分からない」がゲートを開けてはならない。
    unreviewed.push(
      'the executable-script lint — could not read the plan to check the gate',
    );
    return { criticals, unreviewed, disclosed };
  }
  // A diff-only (cross-repo lightweight) review has no worktree, so the
  // orchestrator could not have run script-lint — do not fail it closed for a
  // command it cannot run, exactly as the roster never owed it there.
  //
  // 日本語
  // 差分のみ（リポジトリをまたぐ軽量）のレビューにはワークツリーが無いので、オーケストレーターは script-lint を実行できなかった —
  // 実行できないコマンドのためにフェイルクローズしない。ロスターがそこでそれを一度も必要としなかったのとまったく同じ。
  if (reviewMode(plan as RosterPlan) === 'diff-only') {
    return { criticals, unreviewed, disclosed };
  }
  const owed = hasExecutableScript(plan as RosterPlan);
  const reportPath = join(
    dirname(planPath),
    scriptLintReportName(plan.prNumber),
  );
  let report: ScriptLintReport;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8')) as ScriptLintReport;
  } catch {
    // No report. Fail closed ONLY when the diff carried a path-detected script
    // (owed) — otherwise a diff with no scripts would be capped for a command it
    // had no reason to run.
    //
    // The one gap this leaves — a SHEBANG-only script (`hasExecutableScript` is
    // path-only, so `owed` is false for it) whose command was skipped — is closed by
    // a CONTRACT, not by this predicate: SKILL.md has the orchestrator run
    // `qwen review script-lint` on EVERY same-repo review, unconditionally. So a
    // compliant run always writes a report (even "nothing to lint"), the shebang
    // script is linted and appears in it, and it is handled below on its own
    // findings regardless of `owed`. "No report" therefore means the command did not
    // run — the `owed` cap covers the path-detectable case; the shebang case relies
    // on the always-run contract above, which is why it is stated there in prose.
    //
    // 日本語
    // レポートが無い。フェイルクローズするのは差分がパスで検出されたスクリプトを持っていた（owed）場合「だけ」 — さもないと
    // スクリプトの無い差分が、実行する理由の無かったコマンドのために上限を課されてしまう。
    //
    // これが残す唯一の穴 — コマンドが飛ばされた、シバン（shebang）だけで分かるスクリプト（`hasExecutableScript` はパスだけを見るので、
    // それについて `owed` は false） — は、この述語ではなく「約束」によって閉じる: SKILL.md はオーケストレーターに、同一リポジトリの
    // 「すべての」レビューで無条件に `qwen review script-lint` を実行させる。だから準拠した実行は常にレポートを書き（「lint するもの
    // なし」でも）、シバンのスクリプトは lint されてそこに現れ、`owed` にかかわらず下で自身の指摘として扱われる。したがって
    // 「レポートなし」はコマンドが実行されなかったことを意味する — `owed` の上限はパスで検出できるケースをカバーし、シバンのケースは
    // 上の「常に実行」の約束に依拠する。だからそれは散文でそこに書かれている。
    if (owed) {
      unreviewed.push(
        'the executable-script lint — `qwen review script-lint` produced no report',
      );
    }
    return { criticals, unreviewed, disclosed };
  }
  // A parsed-but-MALFORMED report fails closed too — before the diffHash
  // check dereferences it. The JSON is a side file the review agent can
  // rewrite, and the hash is readable out of that same file, so a "fresh"
  // report proves nothing about provenance; a null entry, a non-array
  // field, or a null root would throw a TypeError in the loops below and
  // lose the whole round, blockers included. The decision is whole-report
  // refusal rather than per-entry salvage — and string entries like
  // `skipped: ["x"]` are deliberately IN that refusal: the linter writes
  // object entries, so a non-object entry is the same untrusted channel,
  // not a shape to render.
  //
  // 日本語
  // パースできたが「不正な」レポートもフェイルクローズする — diffHash のチェックがそれを参照するより前に。JSON はレビュー
  // エージェントが書き換えられるサイドファイルで、ハッシュもその同じファイルから読めるので、「新しい」レポートは出所について何も
  // 証明しない。null のエントリ、配列でないフィールド、null のルートは下のループで TypeError を投げ、ブロッカーも含めラウンド全体を
  // 失う。判断はエントリごとの救済ではなくレポート全体の拒否 — そして `skipped: ["x"]` のような文字列エントリも意図的にその拒否に
  // 「含める」: リンターはオブジェクトのエントリを書くので、オブジェクトでないエントリは同じ信頼できない経路であり、描画すべき形ではない。
  if (!structurallyValidReport(report)) {
    unreviewed.push(
      'the executable-script lint — the report is malformed; re-run `qwen review script-lint`',
    );
    return { criticals, unreviewed, disclosed };
  }
  // Fail closed on a STALE report — bound to the diff's CONTENT, not a commit. The
  // report carries a hash of the diff it ran against; we re-hash the freshness
  // basis: the plan's captured diff, or the re-anchor refresh diff when the round
  // names one (`lintDiffPath`, validated here — a malformed override must not
  // silently fall back to the old basis and re-publish the stale report). A
  // mismatch means it is not this review's report: a later PR commit (different
  // diff), OR — the local case HEAD cannot see — an uncommitted edit that changes
  // the working-tree diff. An absent hash on EITHER side (the diff could not be
  // read here or there) is unverifiable and also fails closed — `!planDiffHash`
  // handles that explicitly, because `undefined !== undefined` is FALSE and would
  // otherwise accept an arbitrary hashless report. Only both sides present and
  // equal is fresh.
  //
  // 日本語
  // 「古い」レポートでフェイルクローズする — コミットではなく差分の「内容」に結び付ける。レポートは自身が実行された差分のハッシュを
  // 持ち、こちらは鮮度の基準 — 計画が取り込んだ差分、またはラウンドが名指していれば再アンカーの再計算用差分（`lintDiffPath`。
  // ここで検証する — 不正な上書きが黙って古い基準に戻り、古いレポートを再公開してはならない） — をハッシュし直す。不一致は
  // このレビューのレポートではないことを意味する: 後の PR のコミット（別の差分）、または — HEAD からは見えないローカルの場合 —
  // ワーキングツリーの差分を変える未コミットの編集。「どちらか」の側でハッシュが無い（差分をここかあちらで読めなかった）場合も
  // 検証不能でフェイルクローズする — `!planDiffHash` がそれを明示的に扱うのは、`undefined !== undefined` が FALSE で、そうしないと
  // ハッシュの無い任意のレポートを受け入れてしまうからである。両側が存在して等しい場合だけが新しい。
  let freshnessBasis: unknown = plan.diffPathAbsolute;
  if (lintDiffPath !== undefined) {
    if (typeof lintDiffPath !== 'string' || lintDiffPath === '') {
      unreviewed.push(
        'the executable-script lint — lintDiffPath must be a non-empty path string',
      );
      return { criticals, unreviewed, disclosed };
    }
    freshnessBasis = lintDiffPath;
  }
  const planDiffHash = diffHashOf(freshnessBasis);
  if (!planDiffHash || report.diffHash !== planDiffHash) {
    unreviewed.push(
      'the executable-script lint — the report is stale or its diff could not be verified; re-run `qwen review script-lint`',
    );
    return { criticals, unreviewed, disclosed };
  }
  // Process the report's findings REGARDLESS of the path-only owed predicate: the
  // report can name a shebang script (`hook.sh` by its `#!`) that `pathTool` could
  // not, and returning early on the predicate would drop exactly those findings.
  //
  // 日本語
  // パスだけの owed 述語にかかわらず、レポートの指摘を処理する: レポートは `pathTool` が名指せなかったシバンのスクリプト
  // （`#!` による `hook.sh`）を名指しうるので、その述語で早期リターンするとまさにそれらの指摘を落としてしまう。
  for (const file of report.checked ?? []) {
    for (const f of file.findings ?? []) {
      if (f.inDiff && f.level !== 'style') {
        // Folded HERE. This channel joins `bodyCriticals` AFTER
        // `ingestEntryList` ran, so it is the one entry channel the shared
        // fold never sees — and `f.line` and `f.code` are interpolated
        // raw out of a side file the review agent can rewrite, which
        // `structurallyValidReport` only checks for plain-objectness. A
        // fenced block in `f.code` reached the per-line escape as several
        // lines and had its `<` rendered to the reader as a literal
        // `&amp;lt;` (#9940 review, round 31 reverse audit).
        //
        // 日本語
        // 「ここで」畳む。この経路は `ingestEntryList` の実行「後」に `bodyCriticals` に合流するので、共有の畳み込みが決して見ない唯一の
        // エントリ経路である — そして `f.line` と `f.code` は、レビューエージェントが書き換えられるサイドファイルから生のまま埋め込まれ、
        // `structurallyValidReport` はそれがプレーンオブジェクトかどうかしか検査しない。`f.code` 中のフェンス付きブロックが行ごとの
        // エスケープに複数行として届き、その `<` が読み手には文字どおりの `&amp;lt;` として描画された（#9940 のレビュー、ラウンド 31 の
        // リバース監査）。
        criticals.push(
          collapseToLine(
            `${mdField(file.path)}:${f.line} ${f.code} — ${mdField(f.message)} [lint]`,
          ),
        );
      }
    }
  }
  // Each skipped entry carries its OWN reason (not installed, or an irregular file
  // like a symlink) — surface it, rather than hard-coding "not installed". A
  // deferred checker is NOT here: it is its own state, disclosed below without capping.
  // The reason/tool fields are report prose headed for a machine-read body, so
  // their comment grammar goes inert exactly as at every other prose exit — the
  // report is a side file the review agent can rewrite, and a literal
  // `<!-- qwen-review-… -->` there would otherwise post as a live marker.
  //
  // 日本語
  // 飛ばされた各エントリは「自前の」理由（未インストール、またはシンボリックリンクのような不規則なファイル）を持つ — 「未インストール」
  // とハードコードせずにそれを表に出す。先送りされたチェッカーはここに無い: それは独自の状態で、下で上限を課さずに開示する。
  // reason/tool のフィールドは機械が読む本文へ向かうレポートの散文なので、そのコメント構文は他のすべての散文の出口とまったく同じく
  // 無効化する — レポートはレビューエージェントが書き換えられるサイドファイルで、そこの文字どおりの `<!-- qwen-review-… -->` は
  // そうしないと生きたマーカーとして投稿されてしまう。
  for (const s of report.skipped ?? []) {
    unreviewed.push(
      `the executable-script lint — ${mdField(s.path)}: ${stripCommentGrammar(s.reason ?? `${s.tool} unavailable`)}`,
    );
  }
  for (const e of report.errored ?? []) {
    unreviewed.push(
      `the executable-script lint — ${stripCommentGrammar(e.tool)} errored on ${mdField(e.path)}`,
    );
  }
  // A deferred checker portion (actionlint's embedded shell) is disclosed but
  // does not cap — the reader is told the workflow's embedded shell was not
  // linted, without making every workflow PR un-Approvable on the portion we
  // deliberately decline to run. The workflow-level checks ran; their findings
  // arrived through `checked` above and gate like any lint finding.
  // No "the executable-script lint —" prefix here: the body's own wrapper opens
  // with "Not fully linted:", and naming the lint after that header rendered as
  // "Not linted: the executable-script lint" — a sentence about not running a
  // lint on a lint (#10567's posted body). The path and reason carry the facts.
  //
  // 日本語
  // 先送りされたチェッカーの部分（actionlint の埋め込みシェル）は開示するが上限は課さない — 読み手にはワークフローの埋め込みシェルが
  // lint されなかったと伝えるが、意図的に実行を断った部分のせいで、すべてのワークフロー PR を Approve 不能にはしない。ワークフロー
  // レベルのチェックは実行され、その指摘は上の `checked` を通って届き、他の lint 指摘と同様にゲートする。
  // ここでは「the executable-script lint —」の接頭辞を付けない: 本文自身の包みが「Not fully linted:」で始まり、その見出しの後で lint
  // を名指すと「Not linted: the executable-script lint」と描画された — lint に対して lint を実行しなかったという文（#10567 の投稿
  // 本文）。パスと理由が事実を運ぶ。
  for (const d of report.deferred ?? []) {
    const reason = stripCommentGrammar(d.reason ?? `${d.tool} deferred`);
    disclosed.push({
      en: `${mdField(d.path)} — ${reason}`,
      // An older CLI's report has no `reasonZh`; English both halves beats a
      // half-empty sentence. Its comment grammar goes inert like the reason's —
      // the report is agent-rewritable prose either way.
      //
      // 日本語
      // 古い CLI のレポートには `reasonZh` が無い。半分空の文より両方英語の方がよい。そのコメント構文も reason と同様に無効化する —
      // レポートはどちらにせよエージェントが書き換えられる散文である。
      zh: `${mdField(d.path)}——${d.reasonZh ? stripCommentGrammar(d.reasonZh) : reason}`,
    });
  }
  return { criticals, unreviewed, disclosed };
}

/**
 * The report filename the orchestrator writes and this derives — pr-numbered
 * when the plan resolved a PR, a stable local name otherwise (matching the old
 * `agent-prompt` convention so a mid-flight upgrade finds the same file).
 *
 * 日本語
 * オーケストレーターが書き、これが導出するレポートのファイル名 — 計画が PR を解決していれば PR 番号付き、そうでなければ固定の
 * ローカル名（古い `agent-prompt` の慣習に合わせ、途中でのアップグレードでも同じファイルを見つけられるようにする）。
 */
function scriptLintReportName(pr: unknown): string {
  return isPositivePrNumber(pr)
    ? `qwen-review-pr-${pr}-script-lint.json`
    : 'qwen-review-script-lint.json';
}

// ブロッカー一覧の帳簿が受け入れる裁定の語彙 — Step 6 の再確認の巡回が記録する 4 つの裁定。
/** The ruling vocabulary the blocker inventory accounting accepts — the four
 *  dispositions Step 6's re-check walk records. */
const BLOCKER_RULINGS = new Set([
  'fixed',
  'still-stands',
  'cannot-tell',
  'superseded',
]);

/**
 * Cross-check the round's blocker re-check accounting against the inventory
 * `pr-context` wrote beside the context file. The walk itself is prose —
 * "take each live blocker already on the PR and check it against the code" —
 * and prose has been skipped: a round posted REQUEST_CHANGES while a blocker
 * an earlier review had already filed went unruled, surfacing only as a
 * post-review correction (measured; DESIGN.md — The blocker the re-check
 * never ruled (PR #15974)). The inventory is the CLI's own promotion set
 * (the mechanical floor of the walk), the rulings are the orchestrator's
 * accounting, and this gate is the arithmetic that joins them: an inventory
 * item with no ruling is unreviewed scope and caps a would-be Approve at
 * COMMENT, exactly like a dimension nobody reviewed.
 *
 * Inert when the inventory is absent (an older CLI, a run whose pr-context
 * never succeeded — the context-unavailable cap covers that state) or empty
 * (no blockers owed). A MALFORMED inventory fails closed — it is a side file
 * the review agent can rewrite, and a corrupt one must not read as "nothing
 * owed". Malformed RULINGS throw: the channel is typed, and a wrong shape is
 * a compose-time repair, not a silent pass.
 *
 * 日本語
 * ラウンドのブロッカー再確認の帳簿を、`pr-context` がコンテキストファイルの横に書いた一覧と突き合わせる。巡回そのものは散文 —
 * 「PR 上にすでにある生きたブロッカーを一つずつ取り、コードと照合する」 — であり、散文は飛ばされてきた: 以前のレビューがすでに起票
 * していたブロッカーが未裁定のまま、ラウンドが REQUEST_CHANGES を投稿し、それはレビュー後の訂正としてしか表に出なかった（実測。
 * DESIGN.md — The blocker the re-check never ruled (PR #15974)）。一覧は CLI 自身の昇格集合（巡回の機械的な下限）、裁定は
 * オーケストレーターの帳簿、このゲートはそれらを結合する算術である: 裁定の無い一覧項目は未レビューの範囲であり、誰もレビュー
 * しなかった観点とまったく同じく、Approve になるはずのものを COMMENT に抑える。
 *
 * 一覧が無い（古い CLI、pr-context が成功しなかった実行 — その状態は context-unavailable の上限がカバーする）か空（負うべき
 * ブロッカーなし）なら無効。「不正な」一覧はフェイルクローズする — それはレビューエージェントが書き換えられるサイドファイルで、
 * 壊れたものを「負うものなし」と読んではならない。不正な「裁定」は例外を投げる: 経路は型付きで、形の誤りは compose 時に直すべき
 * ものであって、黙って通すものではない。
 */
export function blockerReCheckGate(
  planPath: string,
  rulings: unknown,
): { unreviewed: string[] } {
  const unreviewed: string[] = [];
  let plan: { prNumber?: unknown };
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    // Same fail-closed stance as scriptLintGate: an unreadable plan cannot
    // prove the walk was unowed.
    //
    // 日本語
    // scriptLintGate と同じフェイルクローズの姿勢: 読めない計画では、巡回が不要だったことを証明できない。
    return {
      unreviewed: [
        'the blocker re-check — could not read the plan to check the gate',
      ],
    };
  }
  const pr = plan.prNumber;
  if (!isPositivePrNumber(pr)) return { unreviewed };
  const inventoryPath = join(
    dirname(planPath),
    `qwen-review-pr-${pr}-context-blockers.json`,
  );
  let raw: string;
  try {
    raw = readFileSync(inventoryPath, 'utf8');
  } catch {
    return { unreviewed }; // no inventory → no gate (the field's doc names the states) （一覧なし → ゲートなし。フィールドの doc がその状態を列挙している）
  }
  let inventory: unknown;
  try {
    inventory = JSON.parse(raw);
  } catch {
    return {
      unreviewed: [
        'the blocker re-check — the blocker inventory is malformed; re-run `qwen review pr-context`',
      ],
    };
  }
  const keys = (inventory as { blockers?: unknown })?.blockers;
  // The key shape is the CLI's own (`comment:<id>` / `review:<id>`), and the
  // unruled keys render into the body — validating the shape here is what
  // lets them render without a prose escape: a rewritten inventory carrying
  // markdown or a newline in a "key" is malformed, not renderable.
  //
  // 日本語
  // キーの形は CLI 自身のもの（`comment:<id>` / `review:<id>`）で、未裁定のキーは本文に描画される — ここで形を検証することで、散文の
  // エスケープ無しに描画できる: 「キー」に Markdown や改行を持つ書き換えられた一覧は、描画可能ではなく不正である。
  if (
    !Array.isArray(keys) ||
    keys.some((k) => typeof k !== 'string' || !/^(comment|review):\d+$/.test(k))
  ) {
    return {
      unreviewed: [
        'the blocker re-check — the blocker inventory is malformed; re-run `qwen review pr-context`',
      ],
    };
  }
  if (keys.length === 0) return { unreviewed };
  // Typed channel: validate the rulings' shape before accounting with them. （型付きの経路: 帳簿付けに使う前に裁定の形を検証する）
  const accounted = new Set<string>();
  if (rulings !== undefined) {
    if (!Array.isArray(rulings)) {
      throw new Error(
        'compose-review: blockerRulings must be an array of {key, ruling} entries',
      );
    }
    for (let i = 0; i < rulings.length; i++) {
      const entry = rulings[i] as { key?: unknown; ruling?: unknown };
      if (
        !entry ||
        typeof entry !== 'object' ||
        typeof entry.key !== 'string' ||
        entry.key === '' ||
        typeof entry.ruling !== 'string' ||
        !BLOCKER_RULINGS.has(entry.ruling)
      ) {
        throw new Error(
          `compose-review: blockerRulings[${i}] must be {key: <inventory key>, ruling: fixed|still-stands|cannot-tell|superseded}, got ${JSON.stringify(entry)}`,
        );
      }
      accounted.add(entry.key);
    }
  }
  const missing = (keys as string[]).filter((k) => !accounted.has(k));
  if (missing.length > 0) {
    // Name the unruled keys — the disclosure is the repair instruction. The
    // list is bounded the way every body-bound list is: a pathological
    // thread count must not push the body past its own caps.
    //
    // 日本語
    // 未裁定のキーを名指す — 開示が修復の指示になる。一覧は本文に入る他のすべての一覧と同様に抑える: 異常なスレッド数で本文が
    // 自身の上限を超えてはならない。
    const named = missing.slice(0, 10).join(', ');
    const tail = missing.length > 10 ? ` (+${missing.length - 10} more)` : '';
    unreviewed.push(
      `the blocker re-check — ${missing.length} blocker(s) on the PR were not ruled on (${named}${tail})`,
    );
  }
  return { unreviewed };
}

/**
 * Read the test-plan report and turn its rulings into body notes.
 *
 * Unlike `scriptLintGate`, this one **never caps and never blocks**, and every
 * early return is therefore a plain "nothing to say" rather than a fail-closed
 * disclosure. That asymmetry is deliberate on both halves:
 *
 *   - A Test Plan defect is not a code defect. The author claimed a path that
 *     is not there, or a count from a different suite; the diff is unaffected.
 *     Blocking a merge on it would spend the review's one irreversible action
 *     on a documentation nit, and the skill's design philosophy is that a
 *     comment not worth the reader's time costs more than it returns.
 *   - Capping on a MISSING report would cap essentially every PR, because most
 *     PRs produce no notes at all and a run has no way to prove the difference
 *     between "checked, nothing to say" and "never checked" that is worth the
 *     un-Approvability. This is the `deferred`-checker precedent above: a
 *     limitation the author cannot fix must not become a permanent cap.
 *
 * A stale report is dropped in silence for the same reason a stale one is
 * refused elsewhere — a note about a previous commit's Test Plan is worse than
 * no note, and here there is no cap to fall back to.
 *
 * 日本語
 * test-plan のレポートを読み、その裁定を本文の注記に変える。
 *
 * `scriptLintGate` と違い、これは**決して上限を課さずブロックもしない**ので、早期リターンはすべてフェイルクローズの開示ではなく
 * 単なる「言うことなし」である。この非対称性は両方の半分で意図的:
 * - Test Plan の欠陥はコードの欠陥ではない。作者が存在しないパスや別のスイートの件数を主張したのであり、差分は影響を受けない。
 * それでマージをブロックすると、レビューの唯一の取り消せない行動をドキュメントの細かい指摘に費やすことになり、スキルの設計思想は、
 * 読み手の時間に見合わないコメントは得るより失う方が大きい、というものである。
 * - レポートが「無い」ことで上限を課すと、ほぼすべての PR に上限がかかる。ほとんどの PR は注記を何も生まず、実行は「確認して
 * 言うことなし」と「確認しなかった」の違いを、Approve 不能にする価値があるほどには証明できないからである。これは上の `deferred`
 * チェッカーの前例: 作者が直せない制限が恒久的な上限になってはならない。
 *
 * 古いレポートは、他の場所で古いものが拒否されるのと同じ理由で黙って落とす — 前のコミットの Test Plan についての注記は注記なし
 * より悪く、しかもここには頼れる上限が無い。
 */
export function testPlanGate(planPath: string): { notes: string[] } {
  const notes: string[] = [];
  let plan: { prNumber?: unknown; diffPathAbsolute?: unknown };
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    return { notes };
  }
  // A local review has no PR body, so there is no Test Plan to have checked. （ローカルのレビューには PR 本文が無いので、確認すべき Test Plan も無い）
  const pr = plan.prNumber;
  if (!isPositivePrNumber(pr)) return { notes };

  let report: TestPlanReport;
  try {
    report = JSON.parse(
      readFileSync(
        join(dirname(planPath), `qwen-review-pr-${pr}-test-plan.json`),
        'utf8',
      ),
    ) as TestPlanReport;
  } catch {
    return { notes };
  }
  const planDiffHash = diffHashOf(plan.diffPathAbsolute);
  if (!planDiffHash || report.diffHash !== planDiffHash) return { notes };

  for (const claim of report.claims ?? []) {
    if (claim.verdict === 'contradicted') {
      notes.push(
        `${mdField(claim.text)} — ${mdField(claim.observed ?? 'not reproduced')}`,
      );
    } else if (claim.verdict === 'differs') {
      notes.push(
        `${mdField(claim.text)} — this review observed ${mdField(claim.observed ?? 'a different result')}`,
      );
    }
  }
  // The same cap discipline the mutant/hunk probes apply: unbounded notes
  // joined into one line drown the verdict they ride on.
  //
  // 日本語
  // mutant/hunk のプローブが適用するのと同じ上限の規律: 1 行に連結された上限の無い注記は、それが乗る判定を埋もれさせる。
  const MAX_NOTES = 5;
  if (notes.length > MAX_NOTES) {
    const extra = notes.length - MAX_NOTES;
    notes.length = MAX_NOTES;
    notes.push(`and ${extra} more`);
  }
  return { notes };
}

/**
 * Whether the posted body carries the collapsed Chinese version: the plan
 * (fetch-pr's report) recorded Han characters in the PR description. The
 * signal is the CLI's own — never the caller's, who could otherwise toggle
 * the register of a certified body. A local plan has no such field, and a
 * plan that cannot be read defaults to English-only: the language must never
 * take the review down.
 *
 * A recorded `false` is authoritative: `fetch-pr` fetched the body and found
 * no Han, so English-only is the answer and no network is spent — every
 * English-authored PR review takes this path.
 *
 * The field being *absent* is a different state, and the one that shipped an
 * English-only review over a Chinese-authored PR (#7686): `fetch-pr` always
 * writes it, but a `plan-diff` plan never does, and an orchestrator that
 * improvises the pipeline can wire `compose-review` at a plan that is not
 * `fetch-pr`'s report at all. So when the flag is missing yet the plan still
 * carries the PR's identity, recover the signal from the live PR — the real
 * description, which the caller cannot fake, so this hardens the "signal is
 * the CLI's own" property rather than loosening it. Any failure of that fetch
 * falls back to English: the language must never take the review down.
 *
 * 日本語
 * 投稿本文が中国語の折りたたみ版を持つかどうか: 計画（fetch-pr のレポート）が PR の説明に漢字を記録した場合。信号は CLI 自身のもの
 * — 呼び出し側のものでは決してない。そうでないと認証済みの本文の語り口を切り替えられてしまう。ローカルの計画にはそのフィールドが
 * 無く、読めない計画は英語のみが既定: 言語がレビューを落としてはならない。
 *
 * 記録された `false` は権威がある: `fetch-pr` が本文を取得し漢字が無かったのだから、答えは英語のみで、ネットワークは使わない —
 * 英語で書かれた PR のレビューはすべてこの経路をとる。
 *
 * フィールドが「無い」のは別の状態で、中国語で書かれた PR に英語だけのレビューを出荷した状態でもある（#7686）: `fetch-pr` は常に
 * それを書くが、`plan-diff` の計画は決して書かず、パイプラインを即興で組むオーケストレーターは `compose-review` を `fetch-pr` の
 * レポートではない計画に配線しうる。だからフラグが無いのに計画がまだ PR の識別子を持っていれば、実際の PR — 呼び出し側が偽造
 * できない本物の説明 — から信号を復元する。これは「信号は CLI 自身のもの」という性質を緩めるのではなく強化する。その取得の失敗は
 * すべて英語にフォールバックする: 言語がレビューを落としてはならない。
 * 【補足】`\p{Script=Han}` は Unicode の漢字スクリプトに一致する正規表現（`u` フラグが必要）。日本語の漢字も一致する点に注意。
 */
function bilingualFromPlan(
  planPath: string | undefined,
  fetchPrBody: PrBodyFetcher = fetchPrBodyViaGh,
): boolean {
  if (!planPath) return false;
  let plan: unknown;
  try {
    plan = JSON.parse(readFileSync(planPath, 'utf8'));
  } catch {
    return false;
  }
  const han = (plan as { prDescriptionHasHan?: unknown })?.prDescriptionHasHan;
  if (typeof han === 'boolean') {
    return han;
  }
  // The identity rule is shared with the comment anchors (planPrIdentity).
  // The stricter ownerRepo shape changes no outcome: a misshapen one failed
  // the gh fetch and fell back to English anyway.
  //
  // 日本語
  // 識別の規則はコメントアンカーと共有する（planPrIdentity）。より厳格な ownerRepo の形は結果を何も変えない: 形の誤ったものは gh の
  // 取得に失敗し、どのみち英語にフォールバックしていた。
  const pr = planPrIdentity(plan);
  if (!pr) return false;
  try {
    return /\p{Script=Han}/u.test(fetchPrBody(pr.ownerRepo, pr.prNumber));
  } catch {
    return false;
  }
}

// 【補足】yargs がパースする CLI 引数の型（`qwen review compose-review --input ... --comments ... --out ...`）。
interface ComposeReviewCliArgs {
  input: string | undefined;
  comments: string;
  out: string | undefined;
  /** GitHub Enterprise host — routes this command's `gh` calls via GH_HOST. （GitHub Enterprise のホスト — このコマンドの `gh` 呼び出しを GH_HOST 経由でルーティングする） */
  host?: string;
  // 組み立て対象の PR — 復元処理の最初の識別子の出所。`submit` 自身の `--pr` と対称にし、状態の planPath がどうであれ、2 つの境界が
  // 一つの式（呼び出し側 ?? 計画）を共有するようにする。
  /** The PR being composed for — the recovery's first identity source,
   * mirroring `submit`'s own `--pr` so the two boundaries share one formula
   * (caller ?? plan) whatever the state's planPath does. */
  pr?: number;
  // レビュー対象のリポジトリ `owner/repo` — URL 記録の基準の最初のリポジトリの出所。`submit` の `--repo` と対称。
  /** The reviewed repo, `owner/repo` — the URL-record bar's first repo
   * source, mirroring `submit`'s `--repo`. */
  repo?: string;
  // 記録された下限の復元のためのテスト用の継ぎ目 — `submit` と同じ規則: セッション ID が無いときにだけ尊重される。
  /** Test seam for the recorded-floor recovery — same rule as `submit`'s:
   * honoured only when no session id is present. */
  skillArgs?: string;
}

/**
 * The drafted inline comments, read from the file Step 6 is told to pass.
 *
 * Accepts the bare array or the full review-payload shape (`{comments: […]}`),
 * so the same file Step 7 submits can be handed over unchanged. Every entry
 * must open with a severity marker: `countInlineFindings` weighs an unmarked
 * body as nothing, and for a verdict computation "nothing" means a blocker
 * written without its marker approves the review it should have blocked.
 * Step 6 is where the draft is still cheap to fix, so it refuses here.
 *
 * 日本語
 * Step 6 が渡すよう指示されるファイルから、起草済みのインラインコメントを読む。
 *
 * 裸の配列と完全なレビューのペイロードの形（`{comments: […]}`）の両方を受け付けるので、Step 7 が提出するのと同じファイルを
 * そのまま渡せる。すべてのエントリは重大度マーカーで始まらなければならない: `countInlineFindings` はマーカーの無い本文を何も
 * ないものとして重みづけし、判定の計算にとって「何もない」とは、マーカー無しで書かれたブロッカーが、ブロックすべきだった
 * レビューを承認してしまうことを意味する。起草がまだ安く直せるのは Step 6 なので、ここで拒否する。
 */
function readDraftedComments(path: string): DraftedComment[] {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(
      `compose-review: cannot read the comments file ${path}: ` +
        `${(err as Error).message}. Pass the drafted inline comments — the ` +
        `same array the review payload will carry — or a file containing [] ` +
        `when nothing anchors inline.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `compose-review: the comments file ${path} is not JSON: ${(err as Error).message}`,
    );
  }
  const comments = Array.isArray(parsed)
    ? parsed
    : (parsed as { comments?: unknown })?.comments;
  if (!Array.isArray(comments)) {
    throw new Error(
      `compose-review: the comments file ${path} must be a JSON array of ` +
        `comment objects, or a review payload with a \`comments\` array.`,
    );
  }
  const unmarked = unmarkedComments(comments as DraftedComment[]);
  if (unmarked.length > 0) {
    throw new Error(
      `compose-review: comments[${unmarked.join(', ')}] in ${path} open with ` +
        `neither ${CRITICAL_PREFIX} nor ${SUGGESTION_PREFIX}. Every inline ` +
        `comment is a finding and carries its severity first — an unmarked ` +
        `body would be counted as neither, and a blocker that weighs nothing ` +
        `approves the review it should block. Fix the draft, not the counts.`,
    );
  }
  return comments as DraftedComment[];
}

// 【補足】yargs のコマンド定義（CommandModule）。packages/cli/src/commands/review.ts でサブコマンドとして登録される。
// handler の流れ: 1) GH_HOST の設定、2) 状態 JSON（--input または stdin）を読み、テスト用の継ぎ目（env / prBodyFetcher /
// draftedComments）を削除、3) 記録された下限の復元、4) --comments の起草コメントを読んで件数を数え、composeReview() を呼ぶ、
// 5) 結果 JSON を stdout（と --out）に書き、FIX / NOTE / VOLUME / CONVERGENCE / HEALTH / RESIDUAL-RISK / 判定行を stderr に出す。
export const composeReviewCommand: CommandModule = {
  command: 'compose-review',
  describe:
    'Compute the review event and body from the drafted comments and run states (the Step 7 invariant, as code); reads the state JSON from --input or stdin',
  builder: (yargs) =>
    yargs
      .option('input', {
        type: 'string',
        describe: 'Path to the state JSON (omit to read stdin)',
      })
      .option('comments', {
        type: 'string',
        demandOption: true,
        describe:
          'Path to the drafted inline comments JSON (the review payload, or ' +
          'its bare comments array). The inline counts are counted from it, ' +
          'never typed — pass a file containing [] when nothing anchors inline.',
      })
      .option('out', {
        type: 'string',
        describe: 'Also write the {event, body} JSON to this path',
      })
      .option('host', {
        type: 'string',
        describe:
          'GitHub Enterprise host (routes gh via GH_HOST) — needed only when ' +
          'the bilingual body-language recovery has to fetch the PR description',
      })
      .option('pr', {
        type: 'number',
        describe:
          'The PR this compose is for — the recorded-floor recovery binds ' +
          'the record to it first, exactly as submit binds its own --pr. ' +
          'Pass it on every PR review.',
      })
      .option('repo', {
        type: 'string',
        describe:
          '<owner>/<repo> under review — the URL-shaped record bar binds ' +
          'it first, exactly as submit binds its own --repo. Pass it on ' +
          'every PR review.',
      })
      .option('skill-args', {
        type: 'string',
        describe:
          "Path to the CLI-written record of the review's invocation " +
          'arguments, for the recorded-floor recovery. Honoured only when no ' +
          'session id is present (tests) — a real run reads the ' +
          'session-scoped record, exactly as submit does.',
      }),
  handler: async (argv) => {
    const { input, comments, out, host, pr, repo, skillArgs } =
      argv as unknown as ComposeReviewCliArgs;
    // Route this command's own `gh` call — the bilingual recovery's `gh pr view`
    // (see `fetchPrBodyViaGh`) — via the PR's host, exactly as fetch-pr and submit
    // do. Without it a GHE review whose plan lacks the Han flag fetches the body
    // from github.com, fails, and composes an English-only body that disagrees
    // with what `submit` (which routes by host) posts.
    //
    // 日本語
    // このコマンド自身の `gh` 呼び出し — 二言語の復元処理の `gh pr view`（`fetchPrBodyViaGh` を参照） — を、fetch-pr や submit と
    // まったく同じく PR のホスト経由でルーティングする。これが無いと、計画に漢字のフラグが無い GHE のレビューは github.com から本文を
    // 取得して失敗し、（ホストでルーティングする）`submit` が投稿するものと食い違う英語だけの本文を組み立ててしまう。
    setGhHost(host);
    // yargs enforces --comments on the real command line; this covers every
    // other way in (tests, programmatic calls) with the same sentence instead
    // of an ENOENT on `undefined`.
    //
    // 日本語
    // yargs は実際のコマンドラインで --comments を強制する。これはそれ以外のすべての入口（テスト、プログラムからの呼び出し）を、
    // `undefined` に対する ENOENT ではなく同じ文でカバーする。
    if (!comments) {
      throw new Error(
        'compose-review: --comments is required — the inline counts are ' +
          'counted from the drafted comments file, never typed. Pass a file ' +
          'containing [] when nothing anchors inline.',
      );
    }
    const raw = readFileSync(input ?? 0, 'utf8');
    // The input is a JSON the model wrote. `env` decides where the harness
    // transcripts are read from, and it must NOT come from that JSON: a model
    // that wanted an approval could point it at a directory of transcripts it
    // fabricated, which is the whole gate reopened through one extra key. It is a
    // unit-test seam and nothing else, so it is stripped here — the real run
    // always resolves the transcripts from the environment the CLI exported.
    //
    // 日本語
    // 入力はモデルが書いた JSON である。`env` はハーネスのトランスクリプトをどこから読むかを決め、その JSON から来ては「ならない」:
    // 承認が欲しいモデルは、捏造したトランスクリプトのディレクトリをそれで指せてしまい、それはキー 1 つでゲート全体を再び開けることに
    // なる。それは単体テストの継ぎ目にすぎないのでここで取り除く — 本当の実行は常に CLI がエクスポートした環境からトランスクリプトを解決する。
    // 【補足】`delete parsed.env` は JS のプロパティ削除演算子。モデル由来の入力から危険なキーを除去している。
    const parsed = JSON.parse(raw) as ComposeReviewInput;
    delete parsed.env;
    // Same reasoning for the bilingual body-language fetcher: it is a unit-test
    // seam (production reads the PR with `gh pr view`). A state JSON carrying it —
    // even a non-function value like `"suppress"` — would otherwise reach
    // `bilingualFromPlan`, be called, throw, and drop the Chinese fold through the
    // fail-safe. Stripping it here keeps the register the CLI's own, not the
    // caller's, which is the whole point of the seam.
    //
    // 日本語
    // 二言語の本文言語用の取得関数も同じ理由: 単体テストの継ぎ目（本番は `gh pr view` で PR を読む）。それを持つ状態 JSON は — `"suppress"`
    // のような関数でない値でも — そうしないと `bilingualFromPlan` に届き、呼ばれ、例外を投げ、フェイルセーフを通じて中国語の折りたたみを
    // 落としてしまう。ここで取り除けば語り口は呼び出し側ではなく CLI 自身のものに保たれ、それこそこの継ぎ目の要点である。
    delete parsed.prBodyFetcher;
    // Same reasoning: the ledger's contents are the comments this run drafted,
    // read from `--comments` below — not something a state JSON may assert.
    //
    // 日本語
    // 同じ理由: 台帳の内容はこの実行が起草したコメントで、下で `--comments` から読む — 状態 JSON が主張してよいものではない。
    delete parsed.draftedComments;
    // The inline counts are counted, not accepted — `submit` has refused them
    // since the count-beside-the-comments bug, and this boundary refusing them
    // too is what makes the Step 6 line and the posted verdict the same
    // computation on the same source. Silently overwriting instead would let a
    // run keep believing the number it typed.
    //
    // 日本語
    // インラインの件数は受け取るのではなく数える — `submit` は「コメントの横の件数」のバグ以来それを拒否しており、この境界も拒否する
    // ことで、Step 6 の行と投稿される判定が同じ元データに対する同じ計算になる。黙って上書きすると、実行は自分が書いた数を信じ続けてしまう。
    if (
      parsed.criticalsInline !== undefined ||
      parsed.suggestionsInline !== undefined
    ) {
      throw new Error(
        'compose-review: `criticalsInline` / `suggestionsInline` are counted ' +
          'from the --comments file, not taken from the state JSON. Remove ' +
          'them. (A dogfooded run moved its one Critical from `bodyCriticals` ' +
          'to an inline comment, dropped the count on the way, and the ' +
          'verdict line read Approve over a blocker.)',
      );
    }
    // The operator's floor, from the CLI's verbatim record — resolved through
    // the SAME shared helper `submit` uses, with the SAME identity formula:
    // the caller's CLI-typed identity first (this command's --pr/--repo and
    // the effective --host, mirroring submit's own flags), the plan only
    // filling axes the caller did not supply. Caller-first because the
    // plan's PATH arrives through the model-written state — a
    // parseable-but-wrong plan must not choose which identity the record is
    // tested against; symmetric inputs because an asymmetric axis (submit
    // passing repo/host while compose did not) let a URL-shaped record
    // recover at one boundary and not the other — the archive/post split
    // both call sites exist to prevent. A plan-less local target with no
    // --pr recovers nothing; every failure mode returns undefined and
    // leaves the state's value standing. The note names the true source
    // (flag vs setting), and its guard compares the NORMALISED state floor
    // — a case-drifted transcription of the same floor is agreement, not an
    // override to announce.
    //
    // 日本語
    // 運用者の下限を、CLI のそのままの記録から — `submit` が使うのと「同じ」共有ヘルパーを通し、「同じ」識別の式で解決する: 呼び出し側が
    // CLI で書いた識別子（このコマンドの --pr/--repo と実効の --host。submit 自身のフラグと対称）を先に、計画は呼び出し側が与えなかった軸を
    // 埋めるだけ。呼び出し側を先にするのは、計画の「パス」がモデルが書いた状態を通して届くから — パースできるが誤った計画が、記録をどの
    // 識別子に対して検査するかを選んではならない。入力を対称にするのは、非対称な軸（submit は repo/host を渡し compose は渡さない）が、
    // URL の形の記録を一方の境界でだけ復元させたからで — それは両方の呼び出し箇所が防ぐために存在するアーカイブ/投稿の分裂である。
    // --pr の無い計画無しのローカルのターゲットは何も復元しない。失敗モードはすべて undefined を返し、状態の値をそのまま残す。注記は本当の
    // 出所（フラグか設定か）を名指し、そのガードは「正規化した」状態の下限と比較する — 同じ下限の大文字小文字の揺れた書き写しは一致であって、
    // 告知すべき上書きではない。
    const recovered = recordedSeverityFloor({
      planPath: parsed.planPath,
      callerPr:
        typeof pr === 'number' && Number.isSafeInteger(pr) && pr > 0
          ? pr
          : undefined,
      callerRepo:
        typeof repo === 'string' && isOwnerRepo(repo) ? repo : undefined,
      callerHost: resolveGhHost(host),
      defaultSeverityFloor: operatorReviewSettings().severityFloor,
      skillArgs,
    });
    if (
      recovered !== undefined &&
      normalizeSeverityFloor(parsed.severityFloor) !== recovered.floor
    ) {
      writeStderrLine(
        `Severity floor: using ${JSON.stringify(recovered.floor)} from ` +
          (recovered.source === 'explicit'
            ? 'the recorded `--severity-floor` flag'
            : 'the `review.severityFloor` setting resolved against the recorded invocation') +
          `, over the state's ${JSON.stringify(parsed.severityFloor ?? null)} ` +
          `— the CLI's verbatim record outranks the state JSON.`,
      );
      parsed.severityFloor = recovered.floor;
    }
    const drafted = readDraftedComments(comments);
    const result = composeReview(
      {
        ...parsed,
        ...countInlineFindings(drafted),
        draftedComments: drafted,
      },
      // Same pin as `submit`: the startup stamp, not a version resolved at
      // compose time — a shared runner can rewrite the install mid-session.
      //
      // 日本語
      // `submit` と同じ固定: compose 時に解決したバージョンではなく起動時の刻印 — 共有ランナーはセッションの途中でインストールを書き換えうる。
      footerVersion(process.env['QWEN_CODE_STARTUP_VERSION']) ??
        (await getCliVersion()),
      operatorReviewSettings().attribution,
      // The anchor's certifying identity is the model the runtime published
      // for this session — Config publishes it per session, the shell tool
      // injects it into this subprocess. It supersedes the typed id, but the
      // launching command can still override the env (and a hijacked
      // orchestrator can forge the marker outright via the API) — the same
      // forgeable posture DESIGN.md records for the cache path.
      // The identity this round runs under — see lib/round-model.ts.
      //
      // 日本語
      // アンカーの認証する識別子は、ランタイムがこのセッションのために公開したモデル — Config がセッションごとにそれを公開し、シェルツールが
      // このサブプロセスに注入する。それは型で書かれた id より優先されるが、起動するコマンドは依然として env を上書きできる（そして乗っ取られた
      // オーケストレーターは API 経由でマーカーを丸ごと偽造できる） — DESIGN.md がキャッシュパスについて記録しているのと同じ偽造可能な姿勢。
      // このラウンドが実行されている識別子 — lib/round-model.ts を参照。
      roundModelIdFrom(process.env),
    );
    // The exact terminal verdict, persisted beside the fields it is computed
    // from. `event` + `cappedBy` alone cannot reconstruct it — a presubmit
    // downgrade also depends on `downgraded`/`downgradedFrom` — and Step 8's
    // archived report copies this line rather than re-deriving a lossy one.
    // The parent's run stamp is echoed into the artifact, mirroring the stop
    // sidecar's fence: `run.ts` accepts only a verdict stamped by ITS run,
    // so a leftover artifact from a concurrent same-stem run — or a file
    // written around this command — never reads as this round's verdict.
    // Absent when no parent published one (an interactive compose), which
    // is exactly when no gate is reading.
    //
    // 日本語
    // 正確な端末の判定を、それを計算する元のフィールドの横に永続化する。`event` + `cappedBy` だけでは再構成できない — presubmit の格下げは
    // `downgraded`/`downgradedFrom` にも依存する — し、Step 8 のアーカイブされたレポートは、情報の落ちた行を再導出するのではなくこの行を
    // コピーする。親の実行の刻印を成果物にエコーし、停止サイドカーのフェンスと対称にする: `run.ts` は「自分の」実行が刻んだ判定だけを受け
    // 入れるので、並行する同じ語幹の実行の残りの成果物や、このコマンドを迂回して書かれたファイルが、このラウンドの判定と読まれることはない。
    // 親が何も公開しなかった場合（対話的な compose）は存在せず、それはちょうどどのゲートも読んでいないときである。
    const composedRunId = process.env['QWEN_REVIEW_RUN_ID'];
    const json = JSON.stringify(
      {
        ...result,
        verdictLine: verdictLine(result),
        ...(composedRunId ? { runId: composedRunId } : {}),
      },
      null,
      2,
    );
    if (out) {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, json, 'utf8');
    }
    writeStdoutLine(json);
    // The verdict a human reads, next to the JSON a program reads.
    //
    // Step 6 prints a verdict to the terminal, and until now it *composed* one —
    // from the same prose rules this file exists to replace. So a run could skip
    // this command entirely and tell the user whatever it had concluded: dogfooded,
    // one did, and reported an Approve on a review whose coverage check had refused.
    // There is now nothing to compose. This is the sentence; print it.
    //
    // The fixes first, the verdict last. These lines are the orchestrator's copy
    // of what the body's `Not reviewed:` disclosures only describe — the body
    // names what cannot be certified for the PR author; this names the command
    // that repairs it, on the channel the author never sees.
    //
    // 日本語
    // 人間が読む判定を、プログラムが読む JSON の横に。
    //
    // Step 6 は端末に判定を出力し、これまではそれを — このファイルが置き換えるために存在するのと同じ散文の規則から —「組み立てて」いた。
    // だから実行はこのコマンドを丸ごと飛ばして、自分が結論したことを何でもユーザーに伝えられた: ドッグフーディングで実際にそうした実行が
    // あり、カバレッジチェックが拒否したレビューについて Approve と報告した。もう組み立てるものは何も無い。これがその文であり、出力するだけ。
    //
    // 修正方法を先に、判定を最後に。これらの行は、本文の `Not reviewed:` の開示が説明するだけのものの、オーケストレーター向けの写しである —
    // 本文は PR 作者に何が認証できないかを名指し、これは作者が決して見ない経路で、それを直すコマンドを名指す。
    for (const fix of result.remediation) {
      writeStderrLine(`FIX: ${fix}`);
    }
    // The FIXes withheld, and why — beside the FIX lines, on the same
    // channel, so a disclosed gap with no FIX is never a silent one.
    //
    // 日本語
    // 保留した FIX とその理由 — FIX 行の横に、同じ経路で。開示された欠落で FIX の無いものが、黙ったままになることはない。
    for (const note of result.waivedFixes) {
      writeStderrLine(`NOTE: ${note}`);
    }
    // The volume this round adds to the pull request, stated rather than
    // left to be counted by hand — and beside the previous round's when the
    // marker recorded one, because a single number says nothing about a
    // trend. Facts only: no threshold, no advice, no judgement about
    // whether the number is too large. The operator owns that reading; this
    // line only makes it available. (Printed on every compose, not only on
    // posting runs: a report-only round's volume is what the NEXT round's
    // trend is measured against.)
    //
    // 日本語
    // このラウンドが PR に加える量を、手で数えさせるのではなく明示する — マーカーが記録していれば前ラウンドの量も横に。1 つの数だけでは
    // 傾向について何も言わないからである。事実のみ: 閾値も、助言も、数が大きすぎるかどうかの判断も無い。その読みは運用者のもので、この行は
    // それを可能にするだけ。（投稿する実行だけでなく毎回の compose で出力する: レポートのみのラウンドの量も、「次の」ラウンドの傾向の比較対象だから。）
    writeStderrLine(
      `VOLUME: ${result.postedInline} comment(s) this round` +
        ` (${result.postedFresh} reported for the first time)` +
        (result.prevPostedInline === undefined
          ? ''
          : ` (previous round: ${result.prevPostedInline})`),
    );
    // The terminal copy the body's own trim notice promises. The convergence
    // paragraph is the ladder's LAST rank, and unlike the deferral list
    // (findings artifact) or the not-reviewed disclosures (the model's own
    // inputs) it has no other copy anywhere — so the notice's "read them in
    // the terminal report" was a false record until this line existed. Last
    // does not mean safe: a body that reaches trim rank 3 has already shed
    // every other rank, which is exactly when this line is the only copy
    // left.
    //
    // 日本語
    // 本文自身の切り詰め通知が約束する端末用の写し。収束の段落は段階処理の「最後」の段で、先送り一覧（findings 成果物）や未レビューの開示
    // （モデル自身の入力）と違い他のどこにも写しが無い — だからこの行ができるまで、通知の「端末レポートで読んでほしい」は誤った記録だった。
    // 最後だから安全というわけではない: 段 3 に達した本文は他のすべての段をすでに落としており、それはまさにこの行が残った唯一の写しになるときである。
    if (result.convergence) {
      writeStderrLine(`CONVERGENCE: ${result.convergence.en}`);
    }
    // The same promise for the same reason: this block is the FIRST thing the
    // overflow ladder sheds, and the notice points the reader here.
    //
    // 日本語
    // 同じ約束を同じ理由で: このブロックはあふれ時の段階処理が「最初」に落とすもので、通知は読み手をここへ向かわせる。
    if (result.health) {
      writeStderrLine(`HEALTH: ${result.health.en}`);
    }
    // The persistently-critical residual-risk advisory (#9410), when the
    // carried telemetry shows the loop will not self-converge via the floor.
    // Its OWN label, not the CONVERGENCE line's: both can fire in the same
    // round, and one label over two different paragraphs is a terminal
    // record neither an operator nor a parser can split back apart.
    // Advisory only, like the VOLUME line beside it — facts plus the one
    // recommendation that fits, never a threshold, never a decision: the
    // land-with-residual-risk exit is the maintainer's to take. Printed only
    // when the shape is provable; absence is the fail-safe reading.
    //
    // 日本語
    // 持続的に critical な残留リスクの助言（#9410）。持ち回ったテレメトリが、ループが下限によって自ら収束しないことを示すときに出す。
    // CONVERGENCE 行とは「別の」ラベル: 両方が同じラウンドで発火しうるし、2 つの異なる段落に 1 つのラベルを使うと、運用者もパーサーも
    // 分け戻せない端末の記録になる。横の VOLUME 行と同様に助言のみ — 事実と、当てはまる 1 つの推奨で、閾値も判断も無い:
    // land-with-residual-risk の出口をとるかはメンテナーが決める。形が証明できるときだけ出力し、無いことはフェイルセーフな読みである。
    if (result.residualRisk) {
      // ONE line, like `VOLUME:`, `FIX:` and `CONVERGENCE:` beside it. The
      // advisory carries a blank markdown table for the body, so printed
      // verbatim it spread one labelled record over seven lines — six of
      // them unlabelled, which is a record no line-oriented reader (an
      // operator scanning, a `grep`, a log collector) can put back
      // together. Collapsed rather than dropped: the pipes survive, so the
      // inventory's three columns are still all there on the round where
      // the body budget shed the formatted copy and this line is the copy.
      //
      // 日本語
      // 横の `VOLUME:`・`FIX:`・`CONVERGENCE:` と同様に 1 行。助言は本文用の空の Markdown 表を持つので、そのまま出力すると 1 つのラベル付き
      // 記録が 7 行に広がった — そのうち 6 行はラベル無しで、行単位の読み手（目で走査する運用者、`grep`、ログ収集器）が元に戻せない記録になる。
      // 落とすのではなく潰す: パイプ記号は残るので、本文予算が整形済みの写しを落としこの行が唯一の写しになったラウンドでも、一覧の 3 列はすべて残る。
      writeStderrLine(
        `RESIDUAL-RISK: ${convergenceAdvisory(result.residualRisk)
          .en.replace(/\s+/g, ' ')
          .trim()}`,
      );
    }
    writeStderrLine(verdictLine(result));
  },
};

/**
 * A body Critical entry's claim — the id it leads with, when it leads with
 * one, and the title past it. The entry strips through the same fixpoint
 * chain the visible list uses — the ledger marker rides the posted body as
 * an HTML comment, and the autofix grep reads the whole body, comments
 * included. Leading render-nothing residue goes too, for the same reason as
 * the drafted-comment leg: residue before a carried id would defeat the id
 * anchor and silently renumber the finding. Stated once: the ledger builder
 * carries the id this reads, and submit's contradiction gate refuses a
 * `fixed` ruling on it through the same read (#9940 review).
 *
 * 日本語
 * 本文 Critical エントリのクレーム — 先頭にある id（あれば）と、その後のタイトル。エントリは見える一覧が使うのと同じ不動点の連鎖で
 * 除去する — 台帳マーカーは HTML コメントとして投稿本文に乗り、autofix の grep はコメントも含めて本文全体を読むからである。先頭の何も
 * 描画しない残滓も、起草コメントの経路と同じ理由で取り除く: 持ち回り id の前の残滓は id のアンカーを無効にし、指摘の番号を黙って振り
 * 直してしまう。一度だけ記述する: 台帳構築処理はこれが読む id を持ち回り、submit の矛盾ゲートは同じ読み取りを通してそれに対する
 * `fixed` 裁定を拒否する（#9940 のレビュー）。
 */
export function bodyCriticalClaim(
  entry: unknown,
): ReturnType<typeof readClaim> {
  return readClaim(bodyEntryHead(typeof entry === 'string' ? entry : ''));
}

/**
 * A body-Critical entry's head as EVERY reader of the one-line channel
 * takes it — the ledger builder's body leg and `bodyCriticalClaim` alike,
 * stated once (#9940 review, round 28: two readers with two strips let the
 * contradiction gate miss a re-post the same round's ledger recorded).
 * The entry strips through the fixpoint chain the visible list uses, then
 * loses its leading render-nothing residue: residue before a carried id
 * would defeat the id anchor and silently renumber the finding. No
 * indented-code rule applies here — the channel is ONE line rendered as a
 * list item, where leading indentation is not a block.
 *
 * 日本語
 * 1 行の経路の「すべての」読み手 — 台帳構築処理の本文の経路と `bodyCriticalClaim` の両方 — が取る形での、本文 Critical エントリの先頭。
 * 一度だけ記述する（#9940 のレビュー、ラウンド 28: 2 つの読み手が 2 つの除去を使ったため、同じラウンドの台帳が記録した再投稿を矛盾
 * ゲートが見逃した）。エントリは見える一覧が使う不動点の連鎖で除去し、その後先頭の何も描画しない残滓を失う: 持ち回り id の前の残滓は
 * id のアンカーを無効にし、指摘の番号を黙って振り直してしまう。インデントされたコードの規則はここでは適用しない — 経路はリスト項目と
 * して描画される「1 行」で、そこでは先頭のインデントはブロックではない。
 */
function bodyEntryHead(text: string): string {
  return stripForUnattributedPost(text).replace(LEADING_INVISIBLE_RE, '');
}

/**
 * A drafted comment's claim line, projected the way every id consumer must
 * read it: severity marker stripped, forged footer spans and comment-marker
 * lines removed, leading render-nothing residue gone. Residue or a forged
 * span between the marker and a carried id defeats the id anchor — the
 * ledger would silently renumber the finding, and the diagnosis would count
 * a re-post as new work. Stated once so the projections cannot diverge:
 * the submit's contradiction gate and the thread matcher both read carried
 * ids through this same function (#9940 review).
 *
 * 日本語
 * 起草コメントのクレーム行を、すべての id の利用側が読まなければならない形で射影したもの: 重大度マーカーを除去し、偽造フッター範囲と
 * コメントマーカーの行を取り除き、先頭の何も描画しない残滓を除く。マーカーと持ち回り id の間の残滓や偽造範囲は id のアンカーを無効に
 * する — 台帳は指摘の番号を黙って振り直し、診断は再投稿を新しい仕事と数えてしまう。射影が分岐しないよう一度だけ記述する: submit の
 * 矛盾ゲートとスレッド照合の両方が、この同じ関数を通して持ち回り id を読む（#9940 のレビュー）。
 */
export function ledgerClaimLine(body: unknown): string {
  const claim = carriedClaimLine(typeof body === 'string' ? body : '');
  return claim === null
    ? ''
    : stripFooterSpans(stripCommentMarkerLines(claim)).replace(
        LEADING_INVISIBLE_RE,
        '',
      );
}

/**
 * Inline findings the posting floor WOULD have deferred — every
 * Suggestion-severity draft whose claim line carries no deterministic tag,
 * and every Critical whose claim line carries the axis pair the floor
 * defers (#10291).
 *
 * The posture excludes a `[build]`/`[test]`/`[probe]` Suggestion by source
 * at any floor: it is pre-confirmed, and it stays inline whether or not the
 * floor engaged. Counting it as evidence that the floor failed to act reads
 * the posture working as specified as the posture failing — and the tag is
 * read off the CLAIM LINE only, the same window `floorEnforcedReroute` uses,
 * because the body's tail is writable surface a footer can forge.
 *
 * A pathless comment is excluded for the same reason by a different route:
 * it cannot become a deferral entry at all, so no floor could have moved it.
 *
 * 日本語
 * 投稿下限が先送り「したはずの」インラインの指摘 — クレーム行が決定的タグを持たない Suggestion 重大度の起草すべてと、クレーム行が下限の
 * 先送りする軸の組を持つ Critical すべて（#10291）。
 *
 * 姿勢は `[build]`/`[test]`/`[probe]` の Suggestion を、どの下限でもソースによって除外する: それは事前確認済みで、下限が発動しようと
 * しまいとインラインに残る。それを下限が動かなかった証拠として数えると、仕様どおり働く姿勢を失敗している姿勢と読んでしまう — そして
 * タグはクレーム行からだけ読む。`floorEnforcedReroute` が使うのと同じ窓で、本文の末尾はフッターが偽造できる書き込み可能な面だからである。
 *
 * パスの無いコメントも、別の経路で同じ理由により除外する: それはそもそも先送りエントリになりえないので、どの下限もそれを移せなかった。
 */
export function deferrableFindingsInline(drafted: unknown): number {
  if (!Array.isArray(drafted)) return 0;
  let n = 0;
  for (const c of drafted as Array<{ body?: unknown; path?: unknown }>) {
    const sev = severityOf(c);
    if (sev === null) continue;
    const claim = carriedClaimLine(typeof c.body === 'string' ? c.body : '');
    if (sev === 'critical') {
      if (!floorDefersCritical(axesOfClaim(claim))) continue;
    } else if (claim !== null && DETERMINISTIC_TAG_RE.test(claim)) continue;
    // A pathless comment cannot become a deferral entry, so the floor leaves
    // it inline at any posture — the same structural exclusion the reroute
    // makes, and counting it would accuse the floor of failing to move
    // something it has nowhere to move to.
    //
    // 日本語
    // パスの無いコメントは先送りエントリになりえないので、下限はどの姿勢でもそれをインラインに残す — 付け替えが行うのと同じ構造的な除外で、
    // それを数えると、移す先の無いものを移せなかったと下限を責めることになる。
    if (typeof c.path !== 'string' || c.path.trim() === '') continue;
    n++;
  }
  return n;
}

/**
 * This round's drafts in the shape the convergence diagnosis reads.
 *
 * The path travels WHOLE. The recurrence join has to reach across the
 * ledger's `LEDGER_MAX_FILE` cap, but truncating here to meet it does not
 * prevent prefix collisions, it creates them — and it would put a
 * 200-character prefix that names no real file into a posted paragraph. The
 * join matches a truncated ledger entry by prefix instead.
 *
 * Unmarked comments are excluded, through the same predicate `buildLedger`
 * uses: a comment with no severity marker is not a finding — it enters no
 * work list — so counting it as fresh activity would inflate a cluster and
 * satisfy the activity guard that alone keeps the trend off a settled round.
 *
 * `Array.isArray` like its two siblings: `draftedComments` arrives from a
 * model-written state JSON, and a non-array reaching `.map` throws out of
 * `composeReviewBody` and loses the whole round.
 *
 * 日本語
 * このラウンドの起草を、収束の診断が読む形にしたもの。
 *
 * パスは「丸ごと」渡す。再発の結合は台帳の `LEDGER_MAX_FILE` の上限を越えて届く必要があるが、それに合わせてここで切り詰めても接頭辞の
 * 衝突は防げず、むしろ生み出す — しかも実在のファイルを名指さない 200 文字の接頭辞を投稿段落に入れてしまう。結合は代わりに、切り詰め
 * られた台帳エントリを接頭辞で照合する。
 *
 * マーカーの無いコメントは、`buildLedger` が使うのと同じ述語で除外する: 重大度マーカーの無いコメントは指摘ではなく — どの作業リストにも
 * 入らない — ので、それを新しい活動と数えるとクラスタを膨らませ、収束したラウンドで傾向を止めている唯一の活動ガードを満たしてしまう。
 *
 * 2 つの兄弟と同様に `Array.isArray`: `draftedComments` はモデルが書いた状態 JSON から届き、配列でないものが `.map` に届くと
 * `composeReviewBody` から例外が飛び出してラウンド全体を失う。
 */
export function draftedFindingsOf(drafted: unknown): DraftedFinding[] {
  if (!Array.isArray(drafted)) return [];
  const out: DraftedFinding[] = [];
  // Deduped exactly as `idFor` dedupes: the ledger keeps the FIRST comment
  // under a carried id and re-mints this round's id for a second one, so a
  // second draft carrying the same id is a finding this round minted. Passed
  // through raw, it read as a re-post here while the marker's own work list
  // gained a round-N entry — one end calling a comment carried while the
  // other calls it new, which is the drift `readClaim` exists to prevent.
  //
  // 日本語
  // `idFor` が重複排除するのとまったく同じに重複排除する: 台帳は持ち回り id の下の「最初」のコメントを保ち、2 つ目にはこのラウンドの id を
  // 発行し直すので、同じ id を持つ 2 つ目の起草はこのラウンドが発行した指摘である。そのまま通すと、ここでは再投稿と読まれる一方でマーカー
  // 自身の作業リストはラウンド N のエントリを得た — 一方の端はコメントを持ち回りと呼び、もう一方は新規と呼ぶ。それは `readClaim` が防ぐ
  // ために存在する「ずれ」である。
  const seen = new Set<string>();
  for (const c of drafted as Array<{ path?: unknown; body?: unknown }>) {
    if (severityOf(c) === null) continue;
    const { id, fixInduced } = readClaim(ledgerClaimLine(c.body));
    // The same length bound `idFor` applies before it will carry an id: an
    // id the serializer refuses is one no work list can hold, so treating it
    // as a re-post here would call a finding carried that the ledger mints
    // fresh — the two ends disagreeing about one comment.
    //
    // 日本語
    // `idFor` が id を持ち回る前に適用するのと同じ長さの上限: シリアライザーが拒否する id はどの作業リストも持てないので、ここでそれを
    // 再投稿として扱うと、台帳が新規に発行する指摘を持ち回りと呼ぶことになる — 両端が 1 つのコメントについて食い違う。
    const usable =
      id !== undefined && id.length <= LEDGER_MAX_ID ? id : undefined;
    const carried =
      usable !== undefined && !seen.has(usable) ? usable : undefined;
    if (carried !== undefined) seen.add(carried);
    out.push({
      file: typeof c.path === 'string' ? c.path : '',
      ...(carried === undefined ? {} : { carriedId: carried }),
      // Only alongside the id it qualifies. A second draft under an id this
      // round already spent has its `carriedId` dropped just above — the
      // ledger mints it a fresh one — so it is first-time work by the id
      // alone, and carrying the marking without the id would state a
      // relationship to an entry this comment no longer names.
      //
      // 日本語
      // それが修飾する id と一緒の場合のみ。このラウンドがすでに使った id の下の 2 つ目の起草は、すぐ上で `carriedId` を落とされる — 台帳は
      // それに新しい id を発行する — ので id だけ見れば初出の仕事であり、id 無しで印付けを持ち回ると、このコメントがもはや名指さない
      // エントリとの関係を述べることになる。
      ...(carried !== undefined && fixInduced ? { fixInduced: true } : {}),
    });
  }
  return out;
}

/** A body Critical with the axes its typed source entry settled. （型付きの元エントリが確定した軸を持つ本文 Critical） */
export interface BodyCritical {
  text: string;
  direction?: Direction;
  baseline?: Baseline;
}

/**
 * The next round's ledger: every finding this review is posting as its own —
 * the drafted inline comments plus the body Criticals. Low-confidence findings
 * never reach either input (they are terminal-only), so the ledger holds only
 * claims the review stands behind, which is what the next round re-asserts.
 *
 * 日本語
 * 次のラウンドの台帳: このレビューが自分のものとして投稿するすべての指摘 — 起草されたインラインコメントと本文 Critical。低確信度の指摘は
 * どちらの入力にも届かない（端末表示のみ）ので、台帳はレビューが支持するクレームだけを持ち、それが次のラウンドが再主張するものである。
 * 【補足】台帳（Ledger）は、投稿するレビュー本文（PR の説明文ではない）に HTML コメントとして埋め込まれる機械用の記録（lib/ledger.ts の serializeLedger）。
 * 各指摘に `R<ラウンド>-<連番>` の id を振り、次のラウンドはそれを読み戻して同じ指摘を同じ id で追跡する。
 */
export function buildLedger(
  round: number,
  drafted: Array<{ path?: unknown; line?: unknown; body?: unknown }>,
  /**
   * The body Criticals as posted — free text, or a relocated entry whose
   * axes travel TYPED beside its rendered text (#10291): the rendered line
   * wraps the claim in a code span, so nothing can be read back off it.
   *
   * 日本語
   * 投稿されたとおりの本文 Critical — 自由テキスト、または軸が描画テキストの横で「型付き」で移動する移し替えエントリ（#10291）:
   * 描画された行はクレームをコードスパンで包むので、そこからは何も読み戻せない。
   */
  bodyCriticals: ReadonlyArray<string | BodyCritical>,
  /**
   * The previous round's work list, when this round recovered one, and
   * whether that list was COMPLETE.
   *
   * A claimed id that names no entry in a complete list is a stray — a
   * model-written token, not a carry — and recording it mints a finding
   * under a round that never held it, which the next round's recurrence
   * join then CITES in a posted paragraph and counts toward the depth key.
   * The completeness flag is what separates a stray from a legitimately
   * re-voiced entry the marker's byte budget shed: over a shortened list
   * this cannot be told apart, so the id is retained and continuity wins.
   *
   * 日本語
   * 前ラウンドの作業リスト（このラウンドが復元した場合）と、そのリストが「完全」だったかどうか。
   *
   * 完全なリスト中のどのエントリも名指さない主張された id は迷子 — 持ち回りではなく、モデルが書いたトークン — であり、それを記録すると
   * 一度もそれを持たなかったラウンドの下で指摘を発行することになり、次のラウンドの再発の結合がそれを投稿段落で「引用」し、深さのキーに
   * 数えてしまう。完全性のフラグが、迷子と、マーカーのバイト予算が落とした正当に言い直されたエントリを分ける: 短くされたリストの上では
   * 区別できないので、id を保持し、連続性を優先する。
   */
  carriedWorkList?: { ids: ReadonlySet<string>; complete: boolean },
): Ledger & {
  draftedIds: Array<string | undefined>;
  mintedIds: string[];
} {
  const findings: LedgerFinding[] = [];
  // The stamp `submit` applies before posting: index-aligned with
  // `drafted`, undefined at unmarked slots. The ledger marker records the
  // ids; the stamp makes the posted thread roots lead with them — the
  // position the thread lifecycle matches (#9940 review).
  //
  // 日本語
  // `submit` が投稿前に適用する刻印: `drafted` と添字が揃い、マーカーの無い位置は undefined。台帳マーカーは id を記録し、刻印は投稿される
  // スレッドのルートをそれで始めさせる — スレッドの扱いが照合する位置（#9940 のレビュー）。
  const draftedIds: Array<string | undefined> = [];
  // The ids minted FRESH this round — never the carried ones. A fixed
  // ruling retires a previous round's entry, so a minted id colliding
  // with one is the round-off-by-one the submit's contradiction gate
  // polices: the ruling would resolve nothing on the PR while this same
  // pass opens the id's thread as a standing defect (#9940 review).
  //
  // 日本語
  // このラウンドで新規に発行（MINT）した id — 持ち回ったものは含まない。fixed 裁定は前ラウンドのエントリを退役させるので、発行した id が
  // それと衝突するのは、submit の矛盾ゲートが取り締まる「ラウンドの 1 ずれ」である: 裁定は PR 上で何も解決しない一方、この同じパスが
  // その id のスレッドを有効な欠陥として開いてしまう（#9940 のレビュー）。
  const mintedIds: string[] = [];
  const taken = new Set<string>();
  let next = 0;
  /** Is this claimed id one the previous round actually recorded? （この主張された id は、前ラウンドが実際に記録したものか？） */
  const isCarry = (claimed: string): boolean => {
    // The admission bounds come first, and continuity does not override
    // them. An id past `LEDGER_MAX_ID`, at round 0, or claiming a round
    // ahead of this one could never have been in any list this pipeline
    // wrote — so keeping it is not continuity, it is emitting an entry the
    // serializer's own filter then refuses WHOLE: a posted finding exits the
    // work list owing no ruling, the round is mislabelled budget-truncated,
    // and the anchor is withheld. Re-minting costs the entry its cross-round
    // id and nothing else — the same trade the integer-line guard makes.
    //
    // 日本語
    // 受け入れの上限が先で、連続性はそれを上書きしない。`LEDGER_MAX_ID` を超える、ラウンド 0、またはこのラウンドより先のラウンドを主張する
    // id は、このパイプラインが書いたどのリストにも存在しえなかった — だからそれを保つのは連続性ではなく、シリアライザー自身のフィルタが
    // 「丸ごと」拒否するエントリを出力することである: 投稿された指摘が裁定を負わないまま作業リストから出ていき、ラウンドは予算で切り詰め
    // られたと誤って印付けされ、アンカーは保留される。発行し直すコストは、そのエントリのラウンドをまたいだ id だけ — 整数行のガードが行う
    // のと同じ取引である。
    if (claimed.length > LEDGER_MAX_ID) return false;
    const minted = Number(claimed.slice(1).split('-')[0]);
    if (!Number.isSafeInteger(minted) || minted < 1 || minted > round) {
      return false;
    }
    return (
      carriedWorkList === undefined ||
      !carriedWorkList.complete ||
      carriedWorkList.ids.has(claimed)
    );
  };
  /** A carried id if it is free, else the next unused id of THIS round. （持ち回り id が空いていればそれを、そうでなければこのラウンドの次の未使用 id を返す） */
  const idFor = (claimed: string | undefined): string => {
    const carried =
      claimed !== undefined && isCarry(claimed) ? claimed : undefined;
    if (carried && !taken.has(carried)) {
      taken.add(carried);
      return carried;
    }
    let id: string;
    do {
      id = `R${round}-${++next}`;
    } while (taken.has(id));
    taken.add(id);
    mintedIds.push(id);
    return id;
  };
  /**
   * A title the next round can act on. The field's job is "enough to re-locate
   * the claim", and a comment that is nothing but its severity marker leaves it
   * empty — which does not merely degrade the entry, it jams the review: the
   * next round is told every ledger entry is owed a ruling, has no claim to
   * rule on, answers `cannot tell`, and that is `cannot-tell-existing-critical`
   * — a cap. Nothing changes between rounds, so the cap never lifts. Dropping
   * the entry instead would hide a Critical that really was posted, so keep it
   * and hand over the one handle there is.
   *
   * 日本語
   * 次のラウンドが対処できるタイトル。このフィールドの役目は「クレームを再び見つけるのに十分なこと」で、重大度マーカーしかないコメントは
   * それを空にする — それはエントリを劣化させるだけでなく、レビューを詰まらせる: 次のラウンドはすべての台帳エントリに裁定を負うと
   * 告げられ、裁定すべきクレームが無く、`cannot tell` と答え、それは `cannot-tell-existing-critical` — 上限 — になる。ラウンドの間で何も
   * 変わらないので、上限は決して外れない。代わりにエントリを落とすと本当に投稿された Critical を隠してしまうので、保持して存在する唯一の
   * 手がかりを渡す。
   */
  const locatable = (title: string, where: string): string =>
    title || `(comment carried no text — see the posted finding at ${where})`;

  drafted.forEach((c, i) => {
    // ONE severity predicate for the whole package. `severityOf` trims leading
    // whitespace before matching, and it is what `countInlineFindings` — the
    // count the verdict is computed from — and the unmarked-comment gate both
    // use. A second `startsWith` here disagreed on exactly that whitespace: a
    // Critical whose body opened with a newline was counted, was posted, and
    // was silently absent from the ledger, shifting every id after it.
    //
    // 日本語
    // パッケージ全体で「一つ」の重大度の述語。`severityOf` は照合前に先頭の空白をトリムし、`countInlineFindings` — 判定の計算元の件数 — と
    // マーカー無しコメントのゲートの両方がそれを使う。ここでの 2 つ目の `startsWith` はまさにその空白で食い違った: 本文が改行で始まる
    // Critical は数えられ、投稿されたのに、台帳からは黙って欠落し、その後のすべての id をずらした。
    const sev = severityOf(c);
    if (!sev) return;
    // `ledgerClaimLine` is the shared projection — `carriedClaimLine` (the ONE
    // readback statement, also used by presubmit's carried-id extractor) with
    // forged footer spans and leading render-nothing residue stripped off it.
    // The ledger rides the posted body as an HTML comment the autofix grep
    // reads, and residue between the marker and a carried id would defeat the
    // id anchor and silently renumber the finding.
    //
    // 日本語
    // `ledgerClaimLine` は共有の射影 — `carriedClaimLine`（唯一の読み戻しの記述で、presubmit の持ち回り id 抽出も使う）から偽造フッター
    // 範囲と先頭の何も描画しない残滓を除去したもの。台帳は autofix の grep が読む HTML コメントとして投稿本文に乗り、マーカーと持ち回り
    // id の間の残滓は id のアンカーを無効にし、指摘の番号を黙って振り直してしまう。
    const claimLine = ledgerClaimLine(c.body);
    const { id: carried, title } = readClaim(claimLine);
    const file = typeof c.path === 'string' ? c.path : LEDGER_UNKNOWN_FILE;
    const id = idFor(carried);
    draftedIds[i] = id;
    findings.push({
      id,
      sev: sev === 'critical' ? 'C' : 'S',
      // The axes ride as fields and leave the title (#10291): the next
      // round's routing reads them off the side file, and the title's job
      // is to re-locate the claim, not to re-spell its classification.
      //
      // 日本語
      // 軸はフィールドとして乗り、タイトルからは外す（#10291）: 次のラウンドのルーティングはそれをサイドファイルから読み、タイトルの役目は
      // クレームを再び見つけることであって、その分類を綴り直すことではない。
      ...(sev === 'critical' ? ledgerAxes(axesOfClaim(claimLine)) : {}),
      file,
      // The flag marks the EXCEPTION — a real path that happens to be spelled
      // like a stand-in — so the stand-ins themselves cost no marker bytes and
      // a marker written before the flag existed still reads correctly.
      //
      // 日本語
      // フラグは「例外」— たまたま代替名のように綴られた本物のパス — に印を付ける。そうすれば代替名自体はマーカーのバイトを消費せず、
      // フラグが存在する前に書かれたマーカーも正しく読める。
      ...(typeof c.path === 'string' && isStandInName(c.path)
        ? { k: 1 as const }
        : {}),
      // Integer, like the admission test demands: a model-written `12.5`
      // emitted here is refused by the serializer's own filter, which counts
      // the WHOLE entry into `dropped` — retiring a posted finding with no
      // ruling, mislabelling the round as budget-truncated, and withholding
      // the anchor so the next round re-scopes the full diff. Dropping the
      // line alone keeps the finding and costs it only its anchor line.
      //
      // 日本語
      // 受け入れテストが要求するとおり整数: モデルが書いた `12.5` をここで出力すると、シリアライザー自身のフィルタに拒否され、エントリ「全体」が
      // `dropped` に数えられる — 投稿された指摘を裁定なしで退役させ、ラウンドを予算で切り詰められたと誤って印付けし、アンカーを保留して次の
      // ラウンドに差分全体を再スコープさせる。行だけを落とせば指摘は残り、失うのはアンカーの行だけ。
      ...(typeof c.line === 'number' && Number.isInteger(c.line)
        ? { line: c.line }
        : {}),
      title: locatable(
        title,
        `${file}${typeof c.line === 'number' ? `:${c.line}` : ''}`,
      ),
    });
  });
  for (const entry of bodyCriticals) {
    const b = typeof entry === 'string' ? entry : entry.text;
    // The title strips through the same fixpoint chain the visible list
    // uses — the ledger marker rides the posted body as an HTML comment,
    // and the autofix grep reads the whole body, comments included.
    // Leading render-nothing residue goes too, for the same reason as the
    // drafted-comment leg: residue between the marker and a carried id
    // would defeat the id anchor and silently renumber the finding.
    //
    // 日本語
    // タイトルは見える一覧が使うのと同じ不動点の連鎖で除去する — 台帳マーカーは HTML コメントとして投稿本文に乗り、autofix の grep は
    // コメントも含めて本文全体を読むからである。先頭の何も描画しない残滓も、起草コメントの経路と同じ理由で取り除く: マーカーと持ち回り
    // id の間の残滓は id のアンカーを無効にし、指摘の番号を黙って振り直してしまう。
    const head = bodyEntryHead(b);
    const { id: carried, title } = readClaim(head);
    findings.push({
      id: idFor(carried),
      sev: 'C',
      // A typed entry's axes as settled; a free-text entry's off its first
      // line's head slot — the same window the drafted leg reads, since a
      // body Critical's claim line is its first line too.
      //
      // 日本語
      // 型付きエントリの軸は確定したとおりに。自由テキストのエントリの軸は 1 行目の先頭スロットから — 起草の経路が読むのと同じ窓で、本文
      // Critical のクレーム行もその 1 行目だからである。
      ...ledgerAxes(
        typeof entry === 'string' ? axesOfClaim(head.split('\n')[0]) : entry,
      ),
      file: LEDGER_BODY_FILE,
      // The title is the visible item's text: the same neutralize-then-
      // strip order, so a forged footer that rode in wrapped in comment
      // grammar leaves the ledger exactly as it leaves the rendered list —
      // the serializer only escapes `--`, and the autofix grep reads
      // through the escape. The id was read BEFORE the grammar went inert,
      // above: a leading comment is render-nothing residue the id anchor
      // steps over, not prose to surface ahead of the carried id.
      //
      // 日本語
      // タイトルは見える項目のテキスト: 同じ「無効化してから除去する」順序なので、コメント構文に包まれて入ってきた偽造フッターは、描画される
      // 一覧から外れるのとまったく同じように台帳からも外れる — シリアライザーは `--` をエスケープするだけで、autofix の grep はエスケープを
      // 通して読む。id は構文が無効化される「前」、上で読んである: 先頭のコメントは id のアンカーがまたぐ何も描画しない残滓であって、
      // 持ち回り id より前に表に出す散文ではない。
      title: locatable(quotedProse(title, false), 'the review body'),
    });
  }
  return { v: 1, round, findings, draftedIds, mintedIds };
}

/** The terminal verdict, in the words Step 6 is told to print. （端末用の判定行。Step 6 が出力するよう指示される文言そのもの） */
export function verdictLine(r: ComposeReviewResult): string {
  const label: Record<ReviewEvent, string> = {
    APPROVE: 'Approve',
    REQUEST_CHANGES: 'Request changes',
    COMMENT: 'Comment',
  };
  const why: Record<string, string> = {
    'cannot-tell-existing-critical':
      'an existing blocker could not be ruled on',
    'chunk-nobody-read': 'part of the diff was never read',
    'uncoverable-chunk': 'part of the diff cannot be read at all',
    'unreviewed-dimension': 'a dimension nobody reviewed',
    'context-unavailable': "the PR's existing discussion could not be read",
    'unlicensed-deferral': 'findings were deferred without a posture licence',
    'findings-unverified-at-compose':
      'findings were still unverified when the loop ended',
  };
  let line = `Verdict: ${label[r.event]}`;
  // Why an Approve was not available — but only when one would otherwise have been.
  // A cap and a presubmit downgrade are BOTH reasons, and either can be the sole
  // one: a review with no cap state that the presubmit dropped from Approve to
  // Comment has an empty `cappedBy` and `downgraded: true`. Joining `cappedBy`
  // unconditionally then printed `an Approve was NOT available:  — downgraded …`,
  // a dangling colon over nothing. Collect the reasons first, and say the clause
  // only if there is a reason to say it.
  //
  // A coverage cap never softens a Request changes — a confirmed blocker earned
  // that, and naming a constraint that did not bind would send the reader
  // looking for an effect that is not there — so the Approve clause is gated on
  // the base having been an Approve at all. The unverified family is the
  // exception — the delivery floor and the findings file's surviving tags both
  // say the confirmation never happened — and the sentence must name what the
  // reader would otherwise chase: a Comment posted over visible **[Critical]**
  // comments reads as a contradiction until the line says why.
  //
  // 日本語
  // なぜ Approve が得られなかったか — ただし、そうでなければ得られていたはずの場合に限る。上限と presubmit の格下げは「どちらも」理由で、
  // どちらか単独のこともある: 上限状態が無く、presubmit が Approve から Comment に落としたレビューは、`cappedBy` が空で `downgraded: true`。
  // `cappedBy` を無条件に連結すると `an Approve was NOT available:  — downgraded …` と出力され、何も無いところにコロンがぶら下がった。
  // 先に理由を集め、言うべき理由があるときだけ節を言う。
  //
  // カバレッジの上限は Request changes を決して緩めない — 確認済みのブロッカーがそれを得たのであり、効かなかった制約を名指すと、読み手に
  // 存在しない効果を探させてしまう — ので、Approve の節は基本イベントがそもそも Approve だったことを条件にする。未検証の系統は例外 —
  // 成果物の下限も、指摘ファイルに残ったタグも、確認が行われなかったと言う — で、文は読み手がそうでなければ追いかけるものを名指さなければ
  // ならない: 見える **[Critical]** コメントの上に投稿された Comment は、行が理由を言うまで矛盾に見える。
  if (
    r.baseEvent === 'REQUEST_CHANGES' &&
    r.event === 'COMMENT' &&
    (r.cappedBy.includes('criticals-unverified') ||
      r.cappedBy.includes('findings-unverified-at-compose'))
  ) {
    line +=
      ' — a Request changes was NOT available: ' +
      (r.cappedBy.includes('criticals-unverified')
        ? 'its blockers were never verified (they are posted, disclosed as ' +
          'unverified)'
        : 'findings were still unverified when the loop ended (they are ' +
          'posted, disclosed)');
  } else if (r.baseEvent === 'APPROVE' && r.event !== 'APPROVE') {
    const reasons = r.cappedBy.map((c) => why[c] ?? c);
    if (r.downgraded) reasons.push('a presubmit check failed');
    // Empty reasons is a real state, not a gap: the decided-stop re-rule
    // demotes a cleared round's APPROVE to COMMENT with no cap and no
    // presubmit — joining an empty list printed a dangling colon there.
    //
    // 日本語
    // 理由が空なのは実在する状態で、穴ではない: 決定済み停止の再裁定は、解消されたラウンドの APPROVE を上限も presubmit も無しに COMMENT に
    // 格下げする — 空のリストを連結すると、そこでコロンがぶら下がって出力された。
    line += reasons.length
      ? ` — an Approve was NOT available: ${reasons.join('; ')}`
      : ' — a decided-stop re-rule reviews nothing new, so a cleared ' +
        'round comments rather than approves';
  } else if (r.downgradedFrom === 'Request changes') {
    // The decisive case, and the one a review caught. A presubmit downgrade can
    // move a REQUEST_CHANGES — a review with **confirmed Criticals** — down to
    // COMMENT (a self-PR, failing CI). Printed as a bare "Comment — downgraded",
    // that reads to an operator as "minor issues, nothing blocking", while the
    // review has just posted blockers inline. Say what it was.
    //
    // 日本語
    // 決定的なケースで、レビューが捕まえたもの。presubmit の格下げは REQUEST_CHANGES — **確認済み Critical** を持つレビュー — を COMMENT に
    // 落としうる（自分の PR、CI の失敗）。裸の「Comment — downgraded」と出力すると、運用者には「軽微な問題、ブロックなし」と読めるが、
    // レビューはたった今ブロッカーをインラインに投稿したところである。それが何だったかを言う。
    line +=
      ' — Request changes, downgraded to Comment by a presubmit check ' +
      '(the blockers are still posted)';
  } else if (r.downgraded) {
    // A Suggestion-only Comment the presubmit still moved: there was no Approve to
    // lose and no blocker to hide, but the event did change and the user should see
    // it did.
    //
    // 日本語
    // presubmit がそれでも動かした Suggestion だけの Comment: 失う Approve も隠すブロッカーも無かったが、イベントは確かに変わったので、
    // ユーザーはそれを見るべきである。
    line += ' — downgraded by a presubmit check';
  }
  // Not a cap and not a downgrade — the Approve stands. But a bare confident
  // Approve from a run that drafted nothing on a real diff reads as evidence
  // of quality when it is only absence of signal, so the line says which
  // Approve this is. Both numbers are the run's own: the roster the plan
  // required (all on record, or coverage would have capped) and the plan's
  // source-line count.
  //
  // 日本語
  // 上限でも格下げでもない — Approve は有効なまま。だが実際の差分で何も起草しなかった実行からの裸の自信満々の Approve は、信号が無いだけ
  // なのに品質の証拠に読めてしまうので、行はどの Approve なのかを言う。どちらの数も実行自身のもの: 計画が要求したロスター（全員記録済み。
  // でなければカバレッジが上限を課していた）と、計画のソース行数。
  if (r.event === 'APPROVE' && r.lowSignal) {
    line +=
      ` — low signal: none of the ${r.lowSignal.agents} review agents ` +
      `reported a finding on a non-trivial diff ` +
      `(${r.lowSignal.srcDiffLines} source diff lines)`;
  }
  // Deferrals are findings the run stands behind and chose not to request;
  // a verdict line that omits them reads as "nothing was found" on exactly
  // the runs the posture targets. `lowSignal` is mutually exclusive with
  // this by construction — a deferrals-only APPROVE never sets it. The
  // "(listed in the body)" claim turns cap-aware past the rendered line
  // cap: a verdict counting 21 over a body listing 20 is a false record,
  // persisted into the composed JSON and the archived report.
  //
  // 日本語
  // 先送りは、実行が支持しつつ要求しないことを選んだ指摘であり、それを省いた判定行は、姿勢が対象とするまさにその実行で「何も見つからな
  // かった」と読めてしまう。`lowSignal` は構造上これと排他 — 先送りだけの APPROVE がそれを設定することはない。「（本文に記載）」という
  // 主張は描画の行数上限を超えると上限を意識したものになる: 20 件を載せる本文の上で 21 件と数える判定は誤った記録で、組み立てた JSON と
  // アーカイブされたレポートに永続化されてしまう。
  if (r.deferredCount > 0) {
    // Where they are must follow what the body actually carries: the budget
    // can drop the list whole, and "listed in the body" over a body listing
    // none is the same false record the line cap already refuses — stronger,
    // because it is N over zero. This line rides stderr, the composed JSON
    // and the archived report.
    //
    // 日本語
    // それらがどこにあるかは、本文が実際に運ぶものに従わなければならない: 予算は一覧を丸ごと落としうるし、何も載せていない本文の上での
    // 「本文に記載」は、行数上限がすでに拒否しているのと同じ誤った記録 — N 対 0 なのでより強い。この行は stderr、組み立てた JSON、
    // アーカイブされたレポートに乗る。
    const where = r.bodyTrim.deferralList
      ? 'trimmed from the body to fit GitHub’s limit — whole in the findings artifact'
      : `listed in the body${
          r.deferredCount > MAX_DEFERRED_SUGGESTION_LINES
            ? ', truncated — the rest are counted in the run report'
            : ''
        }`;
    // "finding(s)", not "non-Critical finding(s)": since #10291 the count
    // can include a Critical the floor deferred by its axes, and the body's
    // deferral header is where the reader learns which.
    //
    // 日本語
    // 「non-Critical finding(s)」ではなく「finding(s)」: #10291 以降、件数は下限が軸によって先送りした Critical を含みうるので、どれが
    // そうかは本文の先送りの見出しで読み手が知る。
    line += ` — ${r.deferredCount} finding(s) deferred under the convergence posture (${where})`;
  }
  // The enforcement is the CLI overriding what the drafted set was about to
  // post; the operator reading the terminal must see that the override
  // happened, or the drafted comments they watched Step 6 write silently
  // differ from what posted. Read tolerantly (`?.`): this function also
  // runs over parsed result JSONs, and one persisted before the field
  // existed must render its line, not throw over a feature it predates.
  //
  // 日本語
  // 強制は、起草集合が投稿しようとしていたものを CLI が上書きすることである: 端末を読む運用者は上書きが起きたことを見なければならない。
  // さもないと、Step 6 が書くのを見ていた起草コメントが、投稿されたものと黙って異なってしまう。寛容に読む（`?.`）: この関数はパース
  // 済みの結果 JSON に対しても動き、このフィールドが存在する前に永続化されたものは、それより古い機能のせいで例外を投げるのではなく、
  // 行を描画しなければならない。
  // 【補足】`?.`（オプショナルチェーン）と `??`（null 合体演算子）で、古い JSON にフィールドが無くても 0 として扱う。
  if ((r.floorEnforced?.length ?? 0) > 0) {
    // "RESOLVED critical floor", like both sibling disclosure surfaces: the
    // enforcement also fires under `auto` from round 6 — and earlier once
    // the flat-trend streak engages the floor (#9903) — where no literal
    // critical floor exists in the invocation; the round resolved to one.
    //
    // 日本語
    // 2 つの兄弟の開示面と同様に「RESOLVED critical floor」: 強制は `auto` でもラウンド 6 から — そして平坦傾向の streak が下限を発動
    // させればそれより早く（#9903） — 発火し、そこでは起動時の引数に文字どおりの critical 下限は存在しない。ラウンドがそれに解決したのである。
    line += ` — ${r.floorEnforced.length} of those moved by CLI floor enforcement (drafted inline past the resolved critical floor)`;
  }
  // Last, and phrased so the terminal line alone carries the ask: this is the
  // line the orchestrator prints verbatim, and on a CI-triggered review it may
  // be all a human reads before opening the PR.
  //
  // 日本語
  // 最後に、そして端末の行だけで依頼が伝わるような言い回しで: これはオーケストレーターがそのまま出力する行であり、CI が起動したレビュー
  // では、人間が PR を開く前に読むのはこれだけかもしれない。
  if (r.approachSignal) {
    line +=
      ` — round ${r.approachSignal.round}, diff grown ` +
      `${r.approachSignal.growth.toFixed(1)}x since first measured ` +
      `(${r.approachSignal.src0} → ${r.approachSignal.srcDiffLines} source diff lines); ` +
      `reconsider the approach, not only the findings`;
  }
  return line;
}
