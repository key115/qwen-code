/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review fetch-pr`: prepare a PR review's working state in a single
// deterministic pass.
//
//   1. Clean any stale worktree / branch from a previously interrupted run
//      so the new run starts fresh.
//   2. `git fetch <remote> pull/<n>/head:qwen-review/pr-<n>` — pull the PR
//      HEAD into a unique local ref (does not modify the user's working
//      tree, unlike `gh pr checkout`).
//   3. `gh pr view ...` to fetch metadata (head/base ref names, head SHA,
//      diff stats, cross-repo flag).
//   4. `git worktree add` to create an ephemeral worktree at
//      `.qwen/tmp/review-pr-<n>` so subsequent steps can run in isolation.
//   5. Capture the review diff to `.qwen/tmp/qwen-review-pr-<n>-diff.txt` and
//      partition it into chunks. Review agents `read_file` a chunk's line
//      range instead of running `git diff` themselves: Shell keeps a 30 000
//      character persistence trigger but returns an approximately 4 000
//      character head-and-tail model preview, which hides most of a large diff
//      from every agent at once. See `lib/diff-plan.ts`.
//   6. Emit a single JSON report describing the resulting state, which the
//      LLM reads to drive the rest of Step 1.
//
// 日本語
// `qwen review fetch-pr`: PR レビューの作業状態を、決定的な（同じ入力なら同じ結果になる）1 回の処理で準備する。
//   1. 以前に中断された実行が残した古いワークツリー/ブランチを片付け、新しい実行をまっさらな状態から始める。
//   2. `git fetch <remote> pull/<n>/head:qwen-review/pr-<n>` で PR の HEAD を一意なローカル ref に取り込む
//      （`gh pr checkout` と違い、利用者の作業ツリーを変更しない）。
//   3. `gh pr view ...` でメタデータ（head/base のブランチ名、head SHA、差分統計、別リポジトリからの PR か）を取得する。
//   4. `git worktree add` で `.qwen/tmp/review-pr-<n>` に一時的なワークツリーを作り、後続ステップを隔離して実行できるようにする。
//   5. レビュー対象の差分を `.qwen/tmp/qwen-review-pr-<n>-diff.txt` に保存し、チャンクに分割する。
//      レビューエージェントは自分で `git diff` を実行せず、チャンクの行範囲を `read_file` で読む。
//      Shell ツールは 30 000 文字で永続化（ファイル退避）に切り替えるが、モデルに返すのは先頭と末尾の
//      約 4 000 文字のプレビューだけなので、大きな差分の大半がすべてのエージェントから見えなくなるためである。
//      `lib/diff-plan.ts` を参照。
//   6. 結果の状態を表す JSON レポートを 1 つ出力する。LLM はそれを読んで Step 1 の残りを進める。
//
// 【補足】このファイルの役割: `qwen review` スキル（/review）の Step 1 で LLM が実行する
// サブコマンド `fetch-pr` の実装。PR を取得してワークツリーを作り、差分と分割計画（plan）を
// JSON レポートとして書き出す。--since による増分レビュー、--resume による中断再開、
// --deadline による時間予算、prebuild（エージェント実行前にワークツリーへ依存をインストールしビルドしておく処理。CI のレビューワークフローが要求する）もここで処理する。
// サブコマンドは packages/cli/src/commands/review.ts で `.command(fetchPrCommand)` として yargs に登録される。
// 関連: ./lib/diff-plan.ts（チャンク分割）、./lib/report.ts（レポート生成）、
// ./lib/incremental-scope.ts（増分スコープ）、../../services/review-worktree-lease.ts（ワークツリーのリース管理）。

import type { CommandModule } from 'yargs';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  clearReviewWorktreeLeaseIfOwned,
  createReviewWorktreeLease,
  recordReviewWorktreeLeaseMergeBase,
  restoreReviewWorktreeLeaseMergeBase,
  readReviewWorktreeLeaseAt,
  reviewLeaseHeldByAnotherSession,
} from '../../services/review-worktree-lease.js';
import {
  redirectedAncestor,
  untrustedGitfile,
  untrustedRepositoryFrom,
} from './lib/worktree.js';
import { resolveGhHost, setGhHost } from './lib/gh.js';
import { getPlatformReader } from './lib/platform/registry.js';
import type { ReviewPlatformReader } from './lib/platform/types.js';
import {
  deadlineOption,
  EFFORT_OPTION,
  type ReviewEffort,
} from './parse-args.js';
import {
  git,
  gitOpt,
  gitProbe as gitExit,
  gitRaw,
  refExists,
  releaseWorktree,
} from './lib/git.js';
import type { NarrowSelection } from './lib/narrow-diff.js';
import { assembleSections, selectNarrowing } from './lib/narrow-diff.js';
import type {
  IncrementalScope,
  WidenedScope,
} from './lib/incremental-scope.js';
import { widenScope } from './lib/incremental-scope.js';
import { containedWorktreeReader } from './lib/worktree-reader.js';
import { PINNED_DIFF_CONFIG, PINNED_DIFF_FLAGS } from './lib/diff-flags.js';
import {
  ensureReviewTmpDir,
  reviewBranch,
  tmpFile,
  worktreePath,
} from './lib/paths.js';
import { planEffortField } from './lib/effort.js';
import {
  automaticReviewRequested,
  DOCS_NAV_PROFILE,
  isStaticDocsNavDiff,
} from './lib/docs-nav-profile.js';
import {
  buildDiffPlan,
  DEFAULT_MAX_CHUNK_LINES,
  READ_FILE_CHAR_CAP,
} from './lib/diff-plan.js';
import {
  buildPlanReport,
  warnOnReportSize,
  type PlanReport,
  stringifyPlanReport,
} from './lib/report.js';
import { resolveMergeBase, type GitProbe } from './lib/merge-base.js';
import { operatorReviewSettings } from './lib/review-settings.js';
import { SHA_RE } from './lib/ledger.js';
import { blobPairs } from './lib/file-verdicts.js';
import {
  appendRunSession,
  ledgerResumeCount,
  readResumeMarker,
  recordResume,
  recordRestart,
  RESUME_MAX,
  currentSessionEntry,
} from './lib/run-ledger.js';
import {
  assessResume,
  type PreviousReport,
  type ResumeRefusal,
} from './lib/resume.js';
import {
  captureDeadline,
  describeResumedWall,
  envDeadlineInForce,
  minutesText,
  parseDeadlineOption,
  recordedPlanDeadline,
  validateDeadlineFlag,
  readBudgetStop,
  clearBudgetStop,
  clearRoundStamps,
} from './lib/deadline.js';
import { certifierMatchesRound, roundModelIdFrom } from './lib/round-model.js';
import {
  PREBUILD_BUDGET_S,
  PREBUILD_ENV,
  prebuildCovered,
  prebuildRequested,
  prebuildWorktree,
  type WorktreeDependencies,
} from './lib/prebuild.js';
import {
  resolveCriticalPosture,
  type CriticalPostureCause,
} from './lib/posture.js';
import { recordedSeverityFloor } from './lib/authorization.js';
import { parseRemoteUrl } from './lib/remote-match.js';

// 【補足】`gh pr view --json ...` の結果のうち、このコマンドが使うフィールド（PR のメタデータ）。
interface PrMetadata {
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  isCrossRepository: boolean;
  authorAssociation?: string;
  /** The PR description, fetched only to detect the author's language. （PR の説明文。作者の言語を判定するためだけに取得する） */
  body?: string;
}

// 【補足】yargs が解析した `fetch-pr` のコマンドライン引数。位置引数は snake_case、
// オプションは yargs が camelCase に変換した名前で入る。
interface FetchPrArgs {
  pr_number: string;
  owner_repo: string;
  remote: string;
  out: string;
  host?: string;
  /** yargs camelCases `--max-chunk-lines`; the snake_case form does not exist. （yargs は `--max-chunk-lines` を camelCase にするので、snake_case 形は存在しない） */
  maxChunkLines: number;
  effort?: ReviewEffort;
  /** `--deadline`: minutes, or `none`; omitted for the tier's default wall. （`--deadline`: 分数または `none`。省略時はティアの既定の制限時間） */
  deadline?: string;
  /**
   * The incremental anchor — the head the last clean round reviewed. Typed
   * as possibly-repeated because yargs collapses a repeated flag into an
   * array and the recovery flow can produce one; `runFetchPr` normalizes.
   *
   * 日本語
   * 増分レビューの起点（アンカー）。前回の問題なしラウンドがレビューした head。
   * yargs は繰り返し指定されたフラグを配列にまとめ、復旧フローがそれを生む可能性があるため、
   * 複数指定ありうる型にしている。正規化は `runFetchPr` が行う。
   */
  since?: string | string[];
  /**
   * Continue the interrupted run at this plan path when its state still
   * matches (worktree at `fetchedSha`, diff bytes unhashed-unchanged, live
   * head unmoved): keep the worktree, do NOT rewrite the plan — its mtime is
   * the run epoch every fence keys on — and re-announce the existing report.
   * When the state does not match, fall through to a fresh fetch; the flag
   * never fails a run that could start over.
   *
   * 日本語
   * 状態がまだ一致する（ワークツリーが `fetchedSha` にあり、差分のバイトが変わっておらず、
   * リモートの head も動いていない）なら、このプラン（plan）パスで中断した実行を続行する。
   * ワークツリーは保持し、プランは書き直さない（プランの mtime は各種フェンスが基準にする
   * 実行開始時刻（run epoch）であるため）。そして既存レポートを再度通知する。
   * 状態が一致しなければ新規取得にフォールバックする。最初からやり直せる実行をこのフラグが失敗させることはない。
   */
  resume?: boolean;
  /**
   * WHO certified the `--since` anchor: the `lastModelId` beside it in the
   * cache, or the `model` beside the marker's `sha`. Copied through verbatim
   * — the orchestrator never compares it to anything, because a comparison
   * stated in prompt text is one that can be skipped, and because the two
   * sides are not even the same kind of string there (`{{model}}` is the bare
   * `config.getModel()`; what the CLI writes is provider-qualified). The gate
   * lives HERE, over `certifierMatchesRound`, which is the same function the
   * marker-recovery ruling uses.
   *
   * Omitted for an anchor nobody certified — a cache written before the
   * field. That is a mismatch, not a pass.
   *
   * 日本語
   * `--since` のアンカーを「誰が」認証したか。キャッシュ内でアンカーの隣にある `lastModelId`、
   * またはマーカーの `sha` の隣にある `model`。値はそのまま受け渡す。
   * オーケストレーター（LLM 側）はこれを何とも比較しない。プロンプト文で指示した比較は
   * 飛ばされうるし、そもそも両者は同じ種類の文字列ですらない（`{{model}}` は素の
   * `config.getModel()`、CLI が書くのはプロバイダー修飾付きの名前）からである。
   * 判定はここ（`certifierMatchesRound`）で行い、これはマーカー復旧の判定と同じ関数である。
   *
   * 誰も認証していないアンカー（このフィールド追加前に書かれたキャッシュ）では省略される。
   * それは「一致」ではなく「不一致」として扱う。
   */
  sinceModel?: string | string[];
}

// 【補足】`fetch-pr` が書き出す JSON レポートの型。PlanReport（差分プランの共通部分）に
// PR 固有のフィールドを交差型（`&`、Java の継承に近いが型の合成）で追加している。
// 後続のサブコマンド（compose-review, cleanup, agent-prompt など）がこのファイルを読む。
type FetchPrResult = PlanReport & {
  /** The review's effort, recorded so the roster reads one value everywhere. （レビューの effort。ロスター（担当表）がどこでも同じ値を読めるよう記録する） */
  effort?: ReviewEffort;
  prNumber: string;
  ownerRepo: string;
  remote: string;
  ref: string;
  fetchedSha: string;
  /**
   * When this review window opened (ISO-8601). `cleanup` audits the PR for
   * writes by the current user inside [fetchedAt, cleanup) that did not go
   * through `qwen review submit` — the submit-only contract's tripwire.
   *
   * 日本語
   * このレビュー期間が始まった時刻（ISO-8601）。`cleanup` は [fetchedAt, cleanup) の間に
   * 現在のユーザーが `qwen review submit` を経由せずに PR へ書き込んでいないかを監査する。
   * 「投稿は submit 経由のみ」という契約の検知装置（tripwire）である。
   */
  fetchedAt: string;
  /**
   * Earliest `fetchedAt` across drift restarts of the SAME PR (the head-drift
   * rule reruns fetch-pr, overwriting this report). Cleanup audits from here,
   * so a write made during an abandoned attempt stays inside the window.
   *
   * 日本語
   * 同じ PR の head ずれ（drift）による再起動をまたいだ最も早い `fetchedAt`
   * （head ずれのルールは fetch-pr を再実行し、このレポートを上書きする）。
   * cleanup はここから監査するので、放棄した試行中の書き込みも監査範囲に残る。
   */
  auditSince: string;
  /** GitHub host this PR lives on (Enterprise), null for github.com — so the
   * cleanup audit queries the same host the review did.
   * （この PR がある GitHub ホスト（Enterprise）。github.com なら null。
   * cleanup の監査がレビューと同じホストに問い合わせるため） */
  host: string | null;
  worktreePath: string;
  baseRefName: string;
  headRefName: string;
  isCrossRepository: boolean;
  authorAssociation?: string;
  diffStat: { files: number; additions: number; deletions: number };
  /**
   * The merge-base diff is EMPTY: the branch tree is byte-identical to its
   * base — the work already landed (a merge resolved everything away, or the
   * PR was superseded). Reviewing it would review nothing; the skill stops and
   * says so instead of fanning out agents over zero hunks.
   *
   * 日本語
   * merge-base との差分が「空」であること。ブランチのツリーがベースとバイト単位で同一で、
   * 作業はすでに取り込まれている（マージで全部解消された、または PR が置き換えられた）。
   * レビューしても何も対象がないので、スキルはハンク 0 個に対してエージェントを展開せず、停止してその旨を伝える。
   */
  emptyDiff?: boolean;
  /**
   * What the prebuild did to the worktree, when this run asked for one
   * (`QWEN_REVIEW_PREBUILD`, set by CI's review workflow — issue #10108):
   * Agent 7's own `build-test --install --build-only`, run here before any
   * agent starts and outside every agent's budget. `installed: true` means
   * the tree holds a complete `node_modules` (npm's own marker, the gate
   * Agent 7 reads), `built: true` that the scoped build closure compiled too,
   * so a probe can run a test before Agent 7 finishes — but never against a
   * workspace in that closure while Agent 7's own build is running: the
   * per-package build script pre-cleans `dist` before each recompile, so an
   * import of a rebuilding sibling resolves against a missing or partial
   * `dist` in that window. Agent 7's install is a no-op on such a tree (its
   * build recompiles). Anything else carries a `note` and the review behaves
   * exactly as it did before the prebuild existed. Absent entirely when no
   * prebuild was asked for or its session-shell cover is absent (every local
   * run) and on an empty diff, where the skill stops before any agent runs.
   *
   * 日本語
   * この実行が prebuild を要求したとき（CI のレビューワークフローが設定する
   * `QWEN_REVIEW_PREBUILD`、issue #10108）、prebuild がワークツリーに何をしたか。
   * これは Agent 7 自身の `build-test --install --build-only` を、どのエージェントも開始する前に、
   * どのエージェントの予算にも含めずにここで実行するものである。
   * `installed: true` はツリーに完全な `node_modules`（npm 自身のマーカーで、Agent 7 が読むゲート）が
   * あること、`built: true` はスコープ内のビルド閉包もコンパイル済みであることを示す。
   * そのためプローブは Agent 7 の完了前にテストを実行できる。ただし Agent 7 自身のビルド実行中に、
   * その閉包内のワークスペースに対して実行してはならない。パッケージごとのビルドスクリプトは
   * 再コンパイル前に `dist` を消すので、その間に再ビルド中の兄弟パッケージを import すると、
   * 存在しないか不完全な `dist` を参照してしまう。このようなツリーでは Agent 7 のインストールは
   * 何もしない（ビルドは再コンパイルする）。それ以外の結果は `note` を持ち、レビューは
   * prebuild が存在しなかった頃とまったく同じ動きをする。
   * prebuild が要求されていない、またはセッションシェルのカバーがない場合（すべてのローカル実行）、
   * およびエージェント起動前にスキルが停止する空差分の場合は、このフィールド自体がない。
   */
  dependencies?: WorktreeDependencies;
  /**
   * The recomputed merge-base diff is far smaller than the PR's advertised
   * GitHub stat — overlapping PRs merged since the author's last rebase have
   * collapsed this one to a residual, and the description likely narrates work
   * that is already on the base branch. The review scope is the RECOMPUTED
   * diff; the body's claims about the rest are description-of-history.
   *
   * 日本語
   * 再計算した merge-base 差分が、GitHub が表示する PR の統計よりはるかに小さい。
   * 作者の最後のリベース以降に重複する PR がマージされ、この PR は残りかすに縮んでいて、
   * 説明文はすでにベースブランチにある作業を語っている可能性が高い。
   * レビュー範囲は「再計算した」差分であり、残りについての本文の記述は履歴の説明にすぎない。
   */
  collapsedFromUpstream?: boolean;
  /** Merge-base of the PR head and its base branch — the diff's left side. （PR の head とベースブランチの merge-base。差分の左側） */
  mergeBaseSha: string | null;
  /** True when the base branch could not be fetched; `mergeBaseSha` may be stale. （ベースブランチを取得できなかったとき true。`mergeBaseSha` が古い可能性がある） */
  baseFetchFailed: boolean;
  /** Project-relative path to the captured diff (null if capture or planning failed). （保存した差分のプロジェクト相対パス。取得かプラン作成に失敗したら null） */
  diffPath: string | null;
  /** Absolute path — `read_file` rejects relative paths. Agents use this. （絶対パス。`read_file` は相対パスを拒否するので、エージェントはこちらを使う） */
  diffPathAbsolute: string | null;
  /**
   * SHA-256 of the captured diff's raw bytes — the identity of WHAT this run
   * reviews, hashed from the same buffer the diff file was written from (the
   * `diffHashOf` discipline: one read, no TOCTOU window). Groundwork for the
   * stack's `--resume` (the next PR): its ruling will compare this against
   * the diff file on disk — a mismatch means the input changed, and changed
   * input re-runs; the checkpoint key is content, never a path or a
   * timestamp. No reader exists at THIS commit. Null when no diff was
   * captured.
   *
   * 日本語
   * 保存した差分の生バイトの SHA-256。この実行が「何を」レビューするかの識別子で、
   * 差分ファイルを書き出したのと同じバッファからハッシュする（`diffHashOf` の方針:
   * 読み込みは 1 回だけで、TOCTOU（確認と使用の間の競合）の隙がない）。
   * スタックの次の PR で入る `--resume` の下準備で、その判定はこれをディスク上の差分ファイルと比較する。
   * 不一致は入力が変わったことを意味し、入力が変われば再実行する。チェックポイントのキーは内容であって、
   * パスやタイムスタンプではない。このコミット時点では読み手は存在しない。差分を取得していなければ null。
   * 【注意: 実装との差異】現在は `--resume` が実装済みで、このファイルの tryResume() がディスク上の差分ハッシュを
   * ./lib/resume.ts の assessResume() に渡し、前回レポートの diffSha256 と照合している。「読み手は存在しない」は古い記述。
   */
  diffSha256: string | null;
  /**
   * True when the PR description contains Han characters — the author writes
   * Chinese. `compose-review` reads it from this report (its `planPath`) and
   * renders the posted body bilingually, English first with the full Chinese
   * version collapsed; the skill mirrors the format on inline comments. A
   * local review's plan has no such field: nothing is posted there.
   *
   * 日本語
   * PR の説明文に漢字（Han 文字）が含まれるとき true（作者が中国語で書いている）。
   * `compose-review` はこのレポート（`planPath`）からこれを読み、投稿本文を二言語で描画する
   * （英語を先に、中国語の全文は折りたたみ）。スキルはインラインコメントでも同じ形式にする。
   * ローカルレビューのプランにはこのフィールドはない（何も投稿しないため）。
   */
  prDescriptionHasHan: boolean;
  /** Source diff lines in the full merge-base range, including on an incremental round. （merge-base 範囲全体のソース差分行数。増分ラウンドでも全体の値） */
  fullSrcDiffLines?: number;
  /**
   * The model this ROUND started under — the runtime identity at capture
   * time, stamped here because nothing else in the flow remembers it.
   *
   * `compose-review` certifies the posted anchor with the model that did the
   * review, and its only other source is `QWEN_CODE_MODEL` read at compose
   * or submit time. That env tracks the session's CURRENT model: the
   * documented deferred-post flow — review under A, `/model` to B, "post
   * comments" — then certified A's range as B, and the next round under B
   * scoped `sha..HEAD` past code B never reviewed. A stamp taken when the
   * diff was captured is the one value that cannot drift out from under the
   * work it describes.
   *
   * Absent on a report written before this field. Compose keeps its previous
   * behaviour there rather than withholding every anchor: a report is written
   * at the start of the round and read at its end, so a missing stamp means
   * the CLI was upgraded between the two — and on a runtime that publishes no
   * model id at all, the runtime side of the comparison is empty too, so the
   * pair is certified by the same declared fallback as before this field.
   *
   * 日本語
   * この「ラウンド」が開始したときのモデル（取得時点の実行時の識別子）。フローの他の場所では
   * 誰も覚えていないので、ここに刻印しておく。
   *
   * `compose-review` は投稿するアンカーを、そのレビューを行ったモデルで認証する。他の情報源は
   * compose/submit 時に読む `QWEN_CODE_MODEL` だけだが、この環境変数はセッションの「現在の」モデルを追う。
   * ドキュメントにある後から投稿するフロー（A でレビュー → `/model` で B に切替 → 「コメントを投稿」）では、
   * A がレビューした範囲を B として認証してしまい、B での次のラウンドは B がレビューしていない
   * コードを越えて `sha..HEAD` に範囲を絞っていた。差分取得時に刻んだ値だけが、それが表す作業から
   * ずれることのない唯一の値である。
   *
   * このフィールド追加前に書かれたレポートにはない。その場合 compose はすべてのアンカーを
   * 保留するのではなく以前の動作を保つ。レポートはラウンドの開始時に書かれ終了時に読まれるので、
   * 刻印がないのは CLI がその間にアップグレードされたことを意味する。また、モデル ID を
   * 公開しないランタイムでは比較の実行時側も空なので、このフィールド以前と同じ既定のフォールバックで認証される。
   */
  reviewModelId?: string;
  /**
   * Where this round's content-verdict candidate landed — the per-file
   * `(base, head)` blob pairs of everything the plan covers, plus the commit
   * anchor. Step 8 promotes it into the review cache on a clean high-effort
   * end (via `cache-commit`). Absent when the capture had no diff to
   * describe, when the blob listing failed, or when the write was refused —
   * each said on stderr.
   *
   * PRODUCER SIDE ONLY at this commit, and the distinction matters because
   * the docs used to read as though the feature had shipped. Nothing reads
   * `fileVerdicts` back yet: the transfer was to be `rescope --cache`, and
   * `rescope` is gone — its scoping moved into `fetch-pr --since`. So a
   * rebase still degrades to a full review today; what the pairs buy is that
   * the record exists and is sound (mode-aware, `.gitattributes`-aware,
   * refusing an added-file pair) when the consumer lands on the `--since`
   * path. Until then this field is groundwork, not rebase survival.
   *
   * 日本語
   * このラウンドの内容判定（content-verdict）候補を書き出した場所。プランが対象とする全ファイルの
   * ファイルごとの `(base, head)` blob ペアとコミットアンカーを含む。Step 8 で high effort の
   * 問題なし終了時に（`cache-commit` 経由で）レビューキャッシュへ昇格させる。
   * 記述すべき差分がない、blob 一覧の取得に失敗した、書き込みが拒否された場合は存在せず、
   * いずれも stderr に理由が出る。
   *
   * このコミット時点では「生成側のみ」であり、以前のドキュメントは機能が出荷済みのように読めたので
   * この区別は重要である。`fileVerdicts` を読み戻すものはまだない。受け渡し先は `rescope --cache` の
   * 予定だったが `rescope` は削除され、そのスコープ処理は `fetch-pr --since` に移った。
   * したがって現在もリベースはフルレビューに劣化する。ペアが提供するのは、消費側が `--since` 経路に
   * 入ったときに記録が存在し健全である（モード対応、`.gitattributes` 対応、追加ファイルのペアは拒否）ことであり、
   * それまではリベース耐性ではなく下準備である。
   */
  cacheCandidatePath?: string;
  /**
   * Present when `--since <sha>` was passed: the incremental-review scoping
   * decision, validated HERE so the orchestrator never hand-runs git against
   * an anchor. `effective: true` without `upToDate` means the diff and plan
   * in this report are the merge-base range narrowed to what changed since
   * the anchor, rather than the whole merge-base range.
   * `upToDate: true` means nothing has landed since the anchor (the anchor is
   * the head, or the commits since it change no bytes) — a fact about the
   * anchor, proven without consulting the base. The diff and plan then cover
   * the FULL range, because the flows that continue past an up-to-date
   * anchor (a model change, `--comment`) run a full review; when that range
   * could not be captured, `diffPath` is null and those flows read the
   * ordinary degraded state, while the flow that stops the round needs no
   * plan at all.
   * `effective: false` carries the reason the anchor was refused, and every
   * reason names a CAUSE: a rebase or force-push (`not-an-ancestor`), a sha
   * this history has never seen (`unknown-commit`), an anchor older than the
   * merge base that would scope WIDER than the PR's diff
   * (`behind-merge-base`), a merge base too stale to rule the clamp on
   * (`base-untrusted`), a capture that threw OR a base-side fault — the
   * base fetch or the merge-base resolution — failed (`capture-failed`), a
   * partitioner that refused to tile (`partition-failed`), or a narrowing
   * that found nothing it could publish (`nothing-to-narrow`). That last one
   * exists because the scope is BUILT from the PR's own diff rather than
   * checked against it, and it covers every shape the build can refuse,
   * deliberately alike: an "undo per feedback" round whose commits put lines
   * back the way the base had them, so the PR no longer displays the undone
   * FILE at all (a file the PR still carries publishes its section whole
   * instead of refusing); a capture on either side whose bytes do not
   * survive UTF-8; a delta the
   * parser cannot read; and the fail-closed refusal — the two captures key
   * the same change differently (a path or a rename git resolves differently
   * across the two ranges), so narrowing would drop a change the PR's diff
   * displays. Every shape keeps the full range: wider, never wrong.
   * On Aone the two ancestry-based reasons (`not-an-ancestor`,
   * `behind-merge-base`) never occur: an AGit-Flow update amends the head
   * in place and orphans the cached sha, so the anchor is ruled WITHOUT
   * ancestry (design D7) and the two heads' diff is read as the update's
   * delta.
   *
   * Whether a PLAN exists is a separate fact, and it is `diffPath`: null
   * means this round has no diff to review, whatever refused the anchor. A
   * reader keys the degraded flow on that, never on the reason — a single
   * field meaning both is what renamed deterministic refusals into the
   * class the skill retries.
   *
   * 日本語
   * `--since <sha>` が渡されたときに存在する、増分レビューのスコープ判定結果。オーケストレーターが
   * アンカーに対して手作業で git を実行しないよう、ここで検証する。
   * `upToDate` なしの `effective: true` は、このレポートの差分とプランが merge-base 範囲全体ではなく、
   * アンカー以降に変わった部分に絞り込まれていることを意味する。
   * `upToDate: true` はアンカー以降に何も入っていない（アンカーが head である、またはその後のコミットが
   * バイトを変えない）ことを意味し、ベースを参照せずに証明できるアンカーについての事実である。
   * このとき差分とプランは範囲「全体」を対象にする。最新のアンカーを越えて続くフロー
   * （モデル変更、`--comment`）はフルレビューを行うからである。その範囲を取得できなかった場合
   * `diffPath` は null で、それらのフローは通常の劣化状態として読み、ラウンドを止めるフローはプランを必要としない。
   * `effective: false` はアンカーを拒否した理由を持ち、どの理由も「原因」を表す:
   *   - リベースや force-push（`not-an-ancestor`）
   *   - この履歴が知らない sha（`unknown-commit`）
   *   - merge base より古く、PR の差分より「広い」範囲になってしまうアンカー（`behind-merge-base`）
   *   - 範囲の切り詰め判定に使うには古すぎる merge base（`base-untrusted`）
   *   - 例外を投げた取得、またはベース側の失敗（ベース取得や merge-base 解決）（`capture-failed`）
   *   - 分割を拒否した分割器（`partition-failed`）
   *   - 公開できるものが何も見つからなかった絞り込み（`nothing-to-narrow`）
   * 最後のものが存在するのは、スコープを PR 自身の差分と照合するのではなく、PR の差分「から」組み立てるからで、
   * 組み立てが拒否しうるすべての形を意図的に同じ扱いにしている。例: 「指摘に従って元に戻した」ラウンドで
   * 行をベースと同じに戻したため、PR が戻したファイルをもう表示しない場合（PR がまだ持つファイルは
   * 拒否せずセクション全体を公開する）、どちらかの側の取得バイトが UTF-8 として正しくない場合、
   * パーサーが読めない差分の場合、そしてフェイルクローズ（安全側に倒す）の拒否、すなわち 2 つの取得が
   * 同じ変更を異なるキーで表す（パスやリネームを Git が 2 つの範囲で異なって解決する）ため、
   * 絞り込むと PR の差分が表示する変更を落としてしまう場合。いずれも範囲全体を保つ（広くはなるが、誤りにはならない）。
   * Aone ではアンカーの祖先関係に基づく 2 つの理由（`not-an-ancestor`, `behind-merge-base`）は発生しない。
   * AGit-Flow の更新は head をその場で amend してキャッシュした sha を孤立させるので、アンカーは
   * 祖先関係なしで判定され（設計 D7）、2 つの head の差分を更新の差分として読む。
   *
   * プランが存在するかどうかは別の事実で、それは `diffPath` で表す。null はこのラウンドに
   * レビューすべき差分がないことを意味し、アンカーを拒否した理由は問わない。読み手は劣化フローの判断を
   * 理由ではなくこちらで行う。1 つのフィールドに両方の意味を持たせたことが、決定的な拒否を
   * スキルが再試行する種類のものに取り違えさせた原因だった。
   */
  incremental?: IncrementalDecision;
};

// 【補足】増分レビュー（--since）の判定結果。FetchPrResult.incremental に入り、
// レポート JSON の一部として後続ステップ（budget.ts の isFixAuditRound など）が読む。
// reason はリテラル型のユニオン（Java の enum に近いが、実体はただの文字列）。
export interface IncrementalDecision {
  since: string;
  effective: boolean;
  upToDate?: boolean;
  reason?:
    | 'unknown-commit'
    | 'not-an-ancestor'
    | 'behind-merge-base'
    | 'nothing-to-narrow'
    | 'cross-model-anchor'
    | 'base-untrusted'
    | 'capture-failed'
    | 'partition-failed';
  /**
   * The left side of the range the published scope was assembled from, as a
   * FULL sha, present exactly when the report's diff is the narrowed scope
   * (`effective` and not `upToDate`). Downstream consumers that recompute
   * their own ranges read it — Agent 7's test-efficacy probe welds `--base`
   * into its brief. It is the merge base, never the anchor: the published
   * hunks are byte-identical hunks of `mergeBase..head`, so that range
   * covers every one of them and never a byte the PR's diff does not
   * display, while the anchor range can carry hunks an undo round netted
   * out of the PR's diff.
   *
   * 日本語
   * 公開したスコープを組み立てた範囲の左側（完全な sha）。レポートの差分が絞り込み済みスコープである
   * とき（`effective` かつ `upToDate` でない）にだけ存在する。独自に範囲を再計算する下流の消費者が読む
   * （Agent 7 のテスト有効性プローブは `--base` をその指示に埋め込む）。これはアンカーではなく常に merge base である。
   * 公開されるハンクは `mergeBase..head` のハンクとバイト単位で同一なので、その範囲はすべてのハンクを含み、
   * PR の差分が表示しないバイトは含まない。一方アンカーからの範囲は、元に戻したラウンドが PR の差分から
   * 相殺したハンクを含みうる。
   */
  diffBase?: string;
  /**
   * Which files the published scope holds and why, present exactly when the
   * scope is the narrowed one. `deltaFiles` are what the round touched;
   * `interaction[]` are still-clean files the one-hop widening pulled back
   * in, each with the edges that did it, so a chunk brief can point its agent
   * at the seam rather than order a from-scratch re-review.
   *
   * 日本語
   * 公開したスコープにどのファイルが含まれ、その理由は何か。スコープが絞り込み版のときだけ存在する。
   * `deltaFiles` はこのラウンドが変更したファイル、`interaction[]` は 1 ホップの拡張で引き戻した
   * 変更なしのファイル（それぞれ引き戻した依存エッジ付き）。これによりチャンクの指示は、
   * 一から再レビューさせるのではなく、エージェントに境目（seam）を示すことができる。
   */
  scope?: IncrementalScope;
  /**
   * The round's posting posture, when the capture resolved it to
   * critical-only (#10104) — present exactly beside an effective scope. It
   * is what flips the round to the fix-audit shape: the territory fan-out
   * regardless of the narrowed delta's size (`isFixAuditRound` in
   * budget.ts) and the posture-narrowed reverse-audit schedule.
   *
   * 日本語
   * 取得時に Critical のみ（#10104）と判定されたときの、このラウンドの投稿姿勢（posture）。
   * 有効なスコープと一緒の場合にだけ存在する。これがラウンドを修正監査（fix-audit）の形に切り替える:
   * 絞り込んだ差分の大きさにかかわらず担当領域ごとに展開し（budget.ts の `isFixAuditRound`）、
   * 姿勢で絞った逆方向監査のスケジュールを使う。
   */
  posture?: 'critical';
  /** Which arm resolved it: the operator's recorded floor, the round
   *  schedule, or the latched flat-trend streak.
   *  （どの条件で決まったか: 操作者が記録した下限、ラウンドのスケジュール、
   *  またはラッチされた横ばい傾向の連続） */
  postureCause?: CriticalPostureCause;
}

/** Thrown when a probe could not answer — the git surface, not a verdict. （プローブが答えられなかったときに投げる。判定結果ではなく、git 側が使えないことを表す） */
class GitUnavailable extends Error {}

/** The git questions the anchor ruling asks, injectable for tests. （アンカー判定が git に尋ねる問い。テスト用に差し替え可能） */
// 【補足】依存性注入（DI）用のインターフェース。本番では runFetchPr 内で git を呼ぶ実装を渡し、
// テストではフェイク実装を渡して resolveIncrementalAnchor を純粋関数として検証する。
export interface AnchorProbe {
  /**
   * `git cat-file -e <sha>` — does this history hold that object? Bare, with
   * no `^{commit}` peel: peeling makes git answer 128 for a well-formed but
   * unknown sha, which is indistinguishable from the surface failing.
   * Commit-ness is `resolveCommit`'s job.
   *
   * 日本語
   * `git cat-file -e <sha>`: この履歴がそのオブジェクトを持っているか。`^{commit}` で剥がさず素のまま問う。
   * 剥がすと、形式は正しいが未知の sha に対して git は 128 を返し、git 自体の失敗と区別できなくなる。
   * コミットかどうかの判定は `resolveCommit` の役目。
   */
  commitExists(sha: string): boolean;
  /** `git merge-base --is-ancestor <a> <b>` — is it behind the fetched head? （取得した head より後ろ（祖先）にあるか） */
  isAncestor(a: string, b: string): boolean;
  /** `git rev-parse <sha>^{commit}` — the full sha, for the head comparison. （head との比較用に完全な sha を得る） */
  resolveCommit(sha: string): string | null;
}

/**
 * Rule on an incremental anchor against the fetched history. Pure — the
 * probe is the git surface — because the SKILL used to ask the orchestrator
 * to run these exact checks by hand, and a hand-run check is one a run can
 * skip. The hex allowlist comes first so an anchor recovered from a marker
 * or cache is never handed to git as something flag-shaped.
 *
 * `diffBase` is the full sha to scope the diff from, null when the diff must
 * stay full-range (anchor refused, or already at the head).
 *
 * `mergeBase`'s `sha`, when one was resolved, is the clamp: an anchor that is
 * an ancestor of the head but OLDER than the merge base would scope a range
 * strictly
 * WIDER than the PR's own diff (`anchor..head` = the PR plus a slice of base
 * history) — re-reviewing already-landed hunks whose comments fall outside
 * every hunk of GitHub's PR diff, where a single one 422s the whole Create
 * Review call. Reachable non-adversarially: commits from the PR branch
 * landing in the base between rounds move the merge base past the cached
 * anchor. A null `sha` skips the clamp, consistent with the capture path's
 * base-free design — but a `fetchFailed` base that DID resolve a sha refuses
 * the anchor: the clamp would then be ruling on a base resolved from a
 * possibly stale local ref, and every sibling guard here (`isEmptyDiff`,
 * `isCollapsedFromUpstream`) declines to rule in that state rather than
 * ruling on it. `{fetchFailed: true, sha: null}` is not that state — there
 * is no clamp to rule at all, and the delta range needs no base.
 *
 * `noAncestry` is the AGit-Flow rule (Aone; design D7). Under AGit-Flow,
 * updating a CR AMENDS the single commit in place: the amended H2 has H1's
 * parent, never H1 itself, so the old head is orphaned and the
 * anchor-behind-head test fails for EVERY update — the amended head never
 * descends from the cached one. (The clamp additionally fails whenever the
 * update also rebased onto newer master, since the merge base then moves
 * past the cached head; a pure amend passes it.) Neither is asked: after
 * the fetch both heads are local, so `anchor..head` IS the update's delta
 * (for a pure amend, exactly the amended lines; if the author also rebased
 * onto newer master, the range additionally carries the rebase drift; the
 * narrowing join reads it only for which files changed and never lets a
 * drift byte reach the published scope, falling back to the full range via
 * `nothing-to-narrow` when the drift touched files outside the CR's diff).
 * The published scope is still assembled
 * from the PR's own diff by the narrowing step, so it cannot carry a hunk
 * the platform does not display, and the `base-untrusted` refusal stays —
 * it guards a capture against a stale base, not a lineage. The existence
 * checks also stay: an anchor the object store does not hold (a fresh
 * clone) cannot be diffed against.
 *
 * 日本語
 * 増分レビューのアンカーを、取得した履歴に照らして判定する。git 操作はプローブ側にあり、この関数自体は
 * 純粋である。以前はスキル（SKILL）がオーケストレーターにまさにこれらの確認を手作業で行わせていたが、
 * 手作業の確認は実行時に飛ばされうるためである。16 進の許可リスト確認を最初に行うので、マーカーや
 * キャッシュから復元したアンカーがフラグのような形で git に渡されることはない。
 *
 * `diffBase` は差分の範囲を始める完全な sha。差分を全範囲のままにすべきとき（アンカー拒否、
 * またはすでに head にある）は null。
 *
 * `mergeBase` の `sha` が解決されていれば、それが切り詰め（clamp）の基準になる。head の祖先だが
 * merge base より「古い」アンカーは、PR 自身の差分より厳密に「広い」範囲（`anchor..head` = PR +
 * ベース履歴の一部）になってしまう。すでに取り込まれたハンクを再レビューし、そのコメントは GitHub の
 * PR 差分のどのハンクにも入らず、1 件でもあると Create Review 呼び出し全体が 422 になる。
 * これは悪意がなくても起こる（ラウンドの間に PR ブランチのコミットがベースに入ると、merge base が
 * キャッシュしたアンカーを越えて進む）。`sha` が null なら切り詰めは省略する（取得経路のベース非依存の設計と一貫）。
 * ただし `fetchFailed` でも sha を解決できたベースはアンカーを拒否する。その場合、切り詰めは古い可能性のある
 * ローカル ref から解決したベースで判定することになり、ここにある兄弟のガード（`isEmptyDiff`,
 * `isCollapsedFromUpstream`）はいずれもその状態で判定せず辞退しているからである。
 * `{fetchFailed: true, sha: null}` はその状態ではない（判定すべき切り詰めがそもそもなく、差分範囲にベースは不要）。
 *
 * `noAncestry` は AGit-Flow のルール（Aone、設計 D7）。AGit-Flow では CR の更新は 1 つのコミットを
 * その場で「amend」する。amend 後の H2 の親は H1 の親であって H1 自身ではないので、古い head は孤立し、
 * 「アンカーが head の後ろにある」テストは「すべての」更新で失敗する。（更新が新しい master への
 * リベースも伴うと merge base がキャッシュした head を越えるので、切り詰めも失敗する。純粋な amend なら通る。）
 * どちらも問わない。取得後は両方の head がローカルにあるので、`anchor..head` がそのまま更新の差分になる
 * （純粋な amend なら amend した行そのもの。作者が新しい master にもリベースしていれば、範囲にリベースの
 * ずれも含まれる。絞り込みの結合処理はそれを変更ファイルの判定にしか使わず、ずれのバイトを公開スコープに
 * 入れない。ずれが CR の差分外のファイルに及べば `nothing-to-narrow` で全範囲にフォールバックする）。
 * 公開スコープは依然として絞り込みステップが PR 自身の差分から組み立てるので、プラットフォームが
 * 表示しないハンクは含まない。`base-untrusted` の拒否も残る（これは系譜ではなく、古いベースに対する取得を守る）。
 * 存在確認も残る: オブジェクトストアにないアンカー（新しいクローン）とは差分を取れない。
 *
 * 【補足】判定の流れ（上から順に早期 return）:
 *   1. 形式不正または存在しない → unknown-commit
 *   2. コミットに解決できない → unknown-commit
 *   3. head と同じ → upToDate（範囲は全体のまま）
 *   4. head の祖先でない（noAncestry 時は省略）→ not-an-ancestor
 *   5. ベース取得失敗だが sha あり → base-untrusted
 *   6. merge base より古い（noAncestry 時は省略）→ behind-merge-base
 *   7. それ以外 → effective（diffBase = 解決済み sha）
 * 呼び出し元はこのファイルの runFetchPr()（--since 処理部）。
 */
export function resolveIncrementalAnchor(
  rawSince: string,
  fetchedSha: string,
  probe: AnchorProbe,
  mergeBase: { sha: string | null; fetchFailed: boolean } | null = null,
  options: { noAncestry?: boolean } = {},
): { incremental: IncrementalDecision; diffBase: string | null } {
  // git resolves hex case-insensitively, and an operator pasting an
  // uppercase sha (some UIs render them that way) was refused before any
  // probe ran, under a reason asserting the history never held it — and the
  // cased value was echoed back, so a recovery flow re-deriving the anchor
  // from the report was refused again every round. Normalise once, here, so
  // the CLI path and the marker path still share one predicate.
  //
  // 日本語
  // git は 16 進を大文字小文字を区別せずに解決する。大文字の sha を貼り付けた操作者（そう表示する UI もある）は、
  // 以前はプローブ実行前に「履歴に存在しない」という理由で拒否され、しかも大文字のまま値がレポートに返されたので、
  // レポートからアンカーを導き直す復旧フローは毎ラウンド再び拒否されていた。
  // ここで一度だけ正規化し、CLI 経路とマーカー経路が同じ判定条件を共有し続けるようにする。
  const since = rawSince.toLowerCase();
  // The SAME shape predicate the ledger marker applies, imported rather than
  // restated: an anchor the marker will not carry must not be one the fetch
  // accepts, or the cache path and the marker path drift apart.
  // 日本語: 台帳（ledger）のマーカーが使うのと「同じ」形式判定を、書き直さずに import して使う。
  // マーカーが保持しないアンカーを fetch が受け入れてはならず、そうでないとキャッシュ経路とマーカー経路が食い違う。
  if (!SHA_RE.test(since) || !probe.commitExists(since)) {
    return {
      incremental: { since, effective: false, reason: 'unknown-commit' },
      diffBase: null,
    };
  }
  // Commit-ness BEFORE ancestry. An existing non-commit object (a blob sha
  // in a cache or marker) passes `cat-file -e`, and asking `merge-base
  // --is-ancestor` about it is an ERROR, not a "no" — which the ancestry
  // probe reports as an unavailable git surface, so the anchor was called
  // transient and retried forever. Resolving first turns that whole class
  // into what it is: an anchor this history holds no commit for.
  //
  // 日本語
  // 祖先関係より「先に」コミットかどうかを確認する。コミット以外の既存オブジェクト（キャッシュやマーカーに
  // 入った blob の sha）は `cat-file -e` を通過し、それについて `merge-base --is-ancestor` を問うと
  // 「いいえ」ではなく「エラー」になる。祖先プローブはそれを git が使えない状態として報告するので、
  // アンカーは一時的な失敗とみなされ永遠に再試行されていた。先に解決することで、この種類全体を本来の姿、
  // すなわち「この履歴にコミットが存在しないアンカー」として扱える。
  const resolved = probe.resolveCommit(since);
  if (resolved === null) {
    return {
      incremental: { since, effective: false, reason: 'unknown-commit' },
      diffBase: null,
    };
  }
  if (resolved === fetchedSha) {
    return {
      incremental: { since, effective: true, upToDate: true },
      diffBase: null,
    };
  }
  // Ancestry is asked about the RESOLVED commit, so a non-commit can no
  // longer reach it and an error here really is the git surface. Not asked
  // at all under `noAncestry` — see the docstring's AGit-Flow paragraph:
  // an amend orphans the cached head, so the test would fail for every
  // update, and the two heads' diff is the update's delta anyway.
  //
  // 日本語
  // 祖先関係は「解決済みの」コミットについて問うので、コミット以外がここに届くことはもうなく、
  // ここでのエラーは本当に git 側の問題である。`noAncestry` のときはまったく問わない（docstring の
  // AGit-Flow の段落を参照）。amend はキャッシュした head を孤立させるので、テストはすべての更新で失敗し、
  // しかも 2 つの head の差分はどのみち更新の差分そのものだからである。
  if (!options.noAncestry && !probe.isAncestor(resolved, fetchedSha)) {
    return {
      incremental: { since, effective: false, reason: 'not-an-ancestor' },
      diffBase: null,
    };
  }
  // Only when a base was actually resolved: with `sha: null` there is no
  // clamp to rule, stale or otherwise, and the docstring's "a null `sha`
  // skips the clamp" holds — the delta range needs no base at all, so a
  // deleted or renamed base branch must not cost a valid anchor its scope.
  // NOT an ancestry test — it fires under `noAncestry` too: the narrowing
  // below assembles the published scope from the base-derived full capture,
  // and a base the run flagged possibly-stale is one every sibling guard
  // declines to rule on.
  //
  // 日本語
  // ベースが実際に解決されたときだけ判定する。`sha: null` なら古かろうがなかろうが判定すべき切り詰めはなく、
  // docstring の「null の `sha` は切り詰めを省略する」が成り立つ。差分範囲にベースはまったく不要なので、
  // ベースブランチが削除・改名されても有効なアンカーのスコープを失わせてはならない。
  // これは祖先テストでは「ない」ので `noAncestry` 下でも発火する。下の絞り込みは公開スコープを
  // ベースから導いた全体取得から組み立てるが、実行が「古いかもしれない」と印を付けたベースは、
  // 兄弟のガードがどれも判定を辞退するものだからである。
  // 【補足】`?.` はオプショナルチェーン（mergeBase が null/undefined なら全体が undefined になり例外にならない）。
  // `!= null` は null と undefined の両方を弾く（Java の null チェックより範囲が広い）。
  if (mergeBase?.fetchFailed && mergeBase.sha != null) {
    return {
      incremental: { since, effective: false, reason: 'base-untrusted' },
      diffBase: null,
    };
  }
  // The clamp. Skipped under `noAncestry` with its sibling: on a rebase
  // onto newer master the merge base moves PAST the cached head, so the
  // clamp fires for every amended-and-rebased update — retiring the anchor
  // there would cost the full range even when the drift stays inside the
  // CR's files and the narrowing join could still scope (it reads the
  // delta for its file list only, so no drift byte is published; drift
  // beyond the CR's files falls back to the full range there anyway).
  //
  // 日本語
  // 切り詰め（clamp）。`noAncestry` 下では兄弟の祖先テストと一緒に省略する。新しい master への
  // リベースでは merge base がキャッシュした head を「越えて」進むので、amend とリベースを伴う
  // すべての更新で切り詰めが発火してしまう。そこでアンカーを退役させると、ずれが CR のファイル内に収まり
  // 絞り込みの結合処理がまだスコープを作れる場合でも全範囲を払うことになる（結合処理は差分をファイル一覧にしか
  // 使わないのでずれのバイトは公開されず、CR のファイル外に及ぶずれはそこで結局全範囲にフォールバックする）。
  if (
    !options.noAncestry &&
    mergeBase?.sha != null &&
    !probe.isAncestor(mergeBase.sha, resolved)
  ) {
    return {
      incremental: { since, effective: false, reason: 'behind-merge-base' },
      diffBase: null,
    };
  }
  return { incremental: { since, effective: true }, diffBase: resolved };
}

/** Count lines of `<ref>:<path>`, or 0 if it does not exist there. （`<ref>:<path>` の行数を数える。その ref に存在しなければ 0） */
// 【補足】ファイル内容をバイト列（Buffer）で取得し、改行バイト 0x0a を数える。
// 文字列にデコードしないので、UTF-8 として不正なバイナリでも数えられる。
// 呼び出し元はこのファイル下部のレポート作成処理（buildPlanReport に渡すコールバック）。
function fileLineCount(ref: string, path: string): number {
  try {
    const buf = gitRaw('show', `${ref}:${path}`);
    if (buf.length === 0) return 0;
    let n = 0;
    for (const b of buf) if (b === 0x0a) n++;
    // A final line without a trailing newline still counts.
    // 日本語: 末尾に改行のない最終行も 1 行として数える。
    return buf[buf.length - 1] === 0x0a ? n : n + 1;
  } catch {
    return 0; // absent at this ref: created by the PR, or deleted by it （この ref には存在しない: PR が作成したか、削除したファイル）
  }
}

/**
 * Allowlist shape for a server-controlled branch name reaching git's argv:
 * a plain branch name and nothing else (twin of aone.ts's guard — see that
 * comment for each admitted channel's wrong outcome). Fail closed: an
 * unusual-but-legal name is refused with a clear metadata-stage error
 * rather than guessed at inside a git invocation. The pseudo-ref set rides
 * the same rejection: `FETCH_HEAD` resolves to the JUST-fetched PR head
 * (merge-base(head, head) = empty diff beside full-range metadata), and
 * `ORIG_HEAD` to an arbitrary ancestor — both shape-legal, both silently
 * wrong. The match is CASE-INSENSITIVE: on case-insensitive filesystems
 * (macOS/Windows defaults) `.git/fetch_head` folds onto `.git/FETCH_HEAD`,
 * so the lowercase spellings reach the same pseudo-refs. `refs/`-prefixed
 * names ride the same rejection: they are legal branch names
 * (`git check-ref-format --branch` accepts `refs/heads/x`), but as a
 * fetch/merge-base argument they resolve QUALIFIED refs the server
 * controls — a wrong base disclosed only by a misdescribing warning.
 *
 * 日本語
 * サーバーが制御するブランチ名が git の引数（argv）に届くときの許可リスト形式。素のブランチ名だけを許す
 * （aone.ts のガードの双子。各経路で何が誤るかはそちらのコメントを参照）。フェイルクローズ:
 * 珍しいが合法な名前は、git 呼び出しの中で推測するのではなく、メタデータ段階の明確なエラーで拒否する。
 * 疑似 ref の集合も同じ拒否に乗る。`FETCH_HEAD` は「たった今」取得した PR の head に解決され
 * （merge-base(head, head) = 全範囲のメタデータの横で空差分）、`ORIG_HEAD` は任意の祖先に解決される。
 * どちらも形式上は合法だが、黙って誤った結果になる。照合は大文字小文字を区別しない。大文字小文字を区別しない
 * ファイルシステム（macOS/Windows の既定）では `.git/fetch_head` が `.git/FETCH_HEAD` と同一視されるので、
 * 小文字表記でも同じ疑似 ref に届くからである。`refs/` で始まる名前も同じく拒否する。これらは合法な
 * ブランチ名（`git check-ref-format --branch` は `refs/heads/x` を受け入れる）だが、fetch/merge-base の
 * 引数としてはサーバーが制御する「修飾付き」ref に解決され、誤った説明の警告でしか気づけない誤ったベースになる。
 */
const GIT_PSEUDO_REFS =
  /^(FETCH|ORIG|MERGE|CHERRY_PICK|REVERT|REBASE|BISECT)_HEAD$/i;

function isPlainBranchName(name: string): boolean {
  return (
    name.toUpperCase() !== 'HEAD' &&
    !GIT_PSEUDO_REFS.test(name) &&
    !name.includes('..') &&
    !/^refs\//i.test(name) &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)
  );
}

/** The real git surface `resolveMergeBase` runs against. （`resolveMergeBase`（lib/merge-base.ts）が使う実際の git 操作） */
const gitProbe: GitProbe = {
  // `--` ends option parsing: the base ref is server-controlled platform
  // metadata (GitHub `baseRefName`, Aone `targetBranch`), and a dash-leading
  // value must never reach git as an option (`git fetch origin
  // --upload-pack=<payload>` executes the attacker-named program on the
  // remote host with the reviewer's credentials).
  //
  // The fetch must ALSO have produced the tracking ref: a bare-name fetch
  // of a TAG exits 0 writing only FETCH_HEAD (`* tag v1.0 -> FETCH_HEAD`),
  // so the fetch "succeeds" yet no `origin/<ref>` exists — and the
  // bare-name fallback then merge-bases against the reviewer's LOCAL tag:
  // a wrong-base diff with baseFetchFailed falsely false. The fetch is an
  // EXPLICIT BRANCH REFSPEC: the source is fully qualified (git dwims a
  // bare name onto a same-named TAG and exits 0 without updating the
  // tracking ref — a pushable, server-controlled shadow that passes the
  // freshness guard it never refreshed), and the destination is the
  // qualified tracking ref. The backstop check is FULLY QUALIFIED
  // (`refs/remotes/…`): an unqualified `origin/<ref>` resolves in
  // refs/tags and refs/heads FIRST, so a tag or branch named
  // `origin/<ref>` — likewise pushable, auto-carried at clone time — would
  // satisfy the check with no tracking ref present.
  //
  // The exit status is KEPT (gitExit, not gitOpt), like the sibling probes,
  // but it splits nothing here: git exits 128 identically for a transient
  // fault and for a deterministic refusal (the base branch deleted on the
  // remote — the refspec fetch fails every time), so the bound on retrying
  // the deterministic member lives where the class is ruled — the demotion
  // arm below and SKILL.md's once-cap — never on the status.
  //
  // 日本語
  // `--` でオプション解析を終える。ベース ref はサーバーが制御するプラットフォームのメタデータ
  // （GitHub の `baseRefName`、Aone の `targetBranch`）であり、ダッシュで始まる値を git のオプションとして
  // 渡してはならない（`git fetch origin --upload-pack=<payload>` は、攻撃者が指定したプログラムを
  // レビュー担当者の認証情報でリモートホスト上で実行してしまう）。
  //
  // fetch は追跡 ref も生成していなければならない。素の名前で「タグ」を fetch すると FETCH_HEAD だけを書いて
  // 終了コード 0 になる（`* tag v1.0 -> FETCH_HEAD`）。fetch は「成功」するが `origin/<ref>` は存在せず、
  // 素の名前へのフォールバックはレビュー担当者の「ローカル」タグに対して merge-base を取ってしまう
  // （baseFetchFailed が誤って false のまま、誤ったベースの差分）。そこで fetch は「明示的なブランチ refspec」にする。
  // 取得元は完全修飾（git は素の名前を同名のタグに推測解決（dwim）し、追跡 ref を更新せずに 0 で終わる。
  // これは push 可能でサーバーが制御する影で、更新もしていない鮮度ガードを通過してしまう）、取得先は修飾付きの追跡 ref。
  // 最後の確認も完全修飾（`refs/remotes/…`）で行う。修飾なしの `origin/<ref>` は refs/tags と refs/heads を
  // 「先に」解決するので、`origin/<ref>` という名前のタグやブランチ（同様に push 可能で、クローン時に自動で
  // 運ばれる）があれば、追跡 ref がなくても確認を通過してしまうからである。
  //
  // 終了ステータスは兄弟のプローブと同様に「保持する」（gitOpt ではなく gitExit）が、ここでは何も分岐しない。
  // git は一時的な障害でも決定的な拒否（リモートでベースブランチが削除され、refspec の fetch が毎回失敗する）
  // でも同じく 128 で終わるので、決定的なケースの再試行回数の上限は種類を判定する場所、すなわち下の
  // 格下げ（demotion）分岐と SKILL.md の「1 回まで」の制限に置き、ステータスには置かない。
  fetch: (remote, ref) =>
    gitExit(
      'fetch',
      remote,
      '--',
      `+refs/heads/${ref}:refs/remotes/${remote}/${ref}`,
    ).status === 0 && refExists(`refs/remotes/${remote}/${ref}`),
  refExists,
  mergeBase: (a, b) => {
    // Three-way exit split like the anchor probes: exit 1 is the only
    // deterministic "no common ancestor"; any other status — an exit-128
    // fatal, the 120s timeout kill, a spawn failure — is the surface being
    // unavailable, thrown so the round demotes to the retryable class
    // instead of folding onto the same null and stamping the deterministic
    // reason. One member folds in anyway, and no exit-status resolution can
    // split it: git ALSO exits 1 when it cannot read the object store on
    // the walk, so a fault there is indistinguishable from an orphan
    // history. The arm below discloses it.
    //
    // `core.commitGraph=false` is #9092's pin, kept: the commit-graph is a
    // cache, and a stale or truncated one answers this walk from data the
    // object store no longer agrees with — a wrong merge base, which is the
    // one input every clamp and the whole narrowing are computed against.
    //
    // 日本語
    // アンカーのプローブと同じく終了コードで 3 分岐する。終了コード 1 だけが決定的な「共通祖先なし」で、
    // それ以外（128 の致命的エラー、120 秒のタイムアウトによる kill、プロセス起動失敗）は git が使えない状態として
    // 例外を投げる。そうすればラウンドは再試行可能な種類に格下げされ、同じ null に畳み込まれて決定的な理由を
    // 刻印されることはない。1 つだけ、どうしても畳み込まれてしまうケースがあり終了コードでは区別できない:
    // git は走査中にオブジェクトストアを読めない場合にも 1 で終わるので、その障害は孤立した履歴と区別できない。
    // 下の分岐がそれを開示する。
    //
    // `core.commitGraph=false` は #9092 の固定で、維持している。commit-graph はキャッシュであり、
    // 古いまたは切り詰められたものは、オブジェクトストアともう一致しないデータからこの走査に答えてしまう。
    // その結果は誤った merge base で、これはすべての切り詰めと絞り込み全体の計算の基になる唯一の入力である。
    const { out, status } = gitExit(
      '-c',
      'core.commitGraph=false',
      'merge-base',
      a,
      b,
    );
    if (status === 0) return out;
    if (status === 1) return null;
    throw new GitUnavailable();
  },
};

function tryRemove(action: () => void): void {
  try {
    action();
  } catch {
    /* idempotent — silent on missing target */
    // 日本語: 冪等（idempotent）。対象が存在しなくても何も言わない。
  }
}

// 【補足】前回の中断した実行が残した PR 用ワークツリーと `qwen-review/pr-<n>` ブランチを削除する。
// runFetchPr() の新規取得の冒頭（手順 1）から呼ばれる。
function cleanStale(prNumber: string): void {
  // The result is READ, because `releaseWorktree` can now refuse: an ancestor
  // symlink above the temp dir means the removal would land in whatever
  // checkout it names, so it declines and says so. Dropping that on the floor
  // left the sweep looking successful and the next `worktree add` wedged at a
  // path nobody was told about — the same "something that should be gone is
  // still there, and nothing said so" the cleanup path reports everywhere else.
  //
  // 日本語
  // 結果を「読む」。`releaseWorktree` は拒否することがあるからだ。一時ディレクトリより上の祖先にシンボリックリンクが
  // あると、削除はそれが指す別のチェックアウトに及んでしまうので、削除を辞退してその旨を返す。それを無視すると
  // 掃除は成功したように見え、次の `worktree add` は誰にも知らされていないパスで詰まる。これは cleanup 経路が
  // 他のどこでも報告している「消えているはずのものが残っていて、何も言われない」と同じ問題である。
  const { existed, freed, reason } = releaseWorktree(worktreePath(prNumber));
  if (existed && !freed) {
    writeStderrLine(
      `Could not free the stale worktree at ${worktreePath(prNumber)}: ${reason}`,
    );
  }
  const ref = reviewBranch(prNumber);
  // Through `lib/git`'s wrapper, not a direct spawn: `branch -D` finds its
  // repository from `process.cwd()` and is a reference-transaction hook
  // channel, so an ungated one runs whatever hooks a planted pointer
  // configures. `gitOpt` never throws, which is what `tryRemove` was for.
  //
  // 日本語
  // 直接プロセスを起動せず `lib/git` のラッパー経由で実行する。`branch -D` は `process.cwd()` からリポジトリを
  // 探し、reference-transaction フックの経路でもあるので、ゲートなしで実行すると仕込まれたポインタが設定した
  // 任意のフックが走ってしまう。`gitOpt` は例外を投げないので、`tryRemove` の役目も果たす。
  if (refExists(ref)) gitOpt('branch', '-D', ref);
}

/** sha256 of a file's raw bytes, or null when it cannot be read. （ファイルの生バイトの sha256。読めなければ null） */
function sha256OfFile(path: string): string | null {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
  } catch {
    return null;
  }
}

// 【補足】判別可能なユニオン型（discriminated union）。`resumed` の true/false で形が変わり、
// `if (outcome.resumed)` で分岐すると TypeScript が各分岐内の型を自動で絞り込む（Java の sealed interface に近い）。
type ResumeOutcome =
  | { resumed: true }
  | { resumed: false; reason: ResumeRefusal; priorFetchedSha: string | null };

/**
 * The `--resume` fast path: rule on the interrupted attempt's state and, when
 * it holds, continue it — every probe is a fact this command gathers itself
 * (git, gh, file hashes, the CLI-written marker), never the orchestrator's
 * account. On a continuation the plan file is NOT touched: its mtime is the
 * run epoch that keeps the first attempt's records, stamps and transcripts
 * inside every reader's fence.
 *
 * 日本語
 * `--resume` の高速経路。中断した試行の状態を判定し、条件が成り立てばそれを続行する。どのプローブも
 * このコマンド自身が集める事実（git、gh、ファイルハッシュ、CLI が書いたマーカー）であり、
 * オーケストレーターの申告には頼らない。続行時はプランファイルに「触れない」。その mtime は、
 * 最初の試行の記録・刻印・トランスクリプトをすべての読み手のフェンス内に保つ実行開始時刻（run epoch）だからである。
 * 【補足】runFetchPr() で args.resume が真のときに呼ばれる。判定本体は ./lib/resume.ts の assessResume()。
 */
function tryResume(
  args: FetchPrArgs,
  wt: string,
  platform: ReviewPlatformReader,
): ResumeOutcome {
  const { pr_number: prNumber, owner_repo: ownerRepo, out } = args;
  let prev: PreviousReport | null = null;
  try {
    prev = JSON.parse(readFileSync(out, 'utf8')) as PreviousReport;
  } catch {
    prev = null;
  }
  // An unreachable forge reads as "unmoved": the worktree and diff hashes
  // pin the content, and presubmit's headDrift re-checks before anything
  // posts. Only the live head OID is needed — a moved head is the one
  // upstream change resume refuses. The read goes through the same platform
  // reader the fresh path uses, so an Aone clone resolves the same way.
  //
  // 日本語
  // フォージ（GitHub 等のホスティング）に到達できない場合は「動いていない」とみなす。ワークツリーと差分のハッシュが
  // 内容を固定しており、何かを投稿する前に presubmit の headDrift が再確認するからである。必要なのは
  // リモートの現在の head OID だけで、head の移動が resume が拒否する唯一の上流の変化である。読み込みは
  // 新規経路と同じプラットフォームリーダーを通すので、Aone のクローンも同じように解決される。
  let liveHeadSha: string | null = null;
  try {
    const oid = platform.getFetchMeta(Number(prNumber), ownerRepo).headRefOid;
    liveHeadSha = typeof oid === 'string' && oid !== '' ? oid : null;
  } catch {
    liveHeadSha = null;
  }
  // The resume cap: how many times this review has already been resumed.
  // Both counters are the CLI's own record; the marker is primary and the
  // session ledger cross-caps it, minus the original run's own first entry.
  // 日本語: resume の上限。このレビューがすでに何回再開されたか。どちらのカウンターも CLI 自身の記録で、
  // マーカーが主、セッション台帳（ledger）が元の実行自身の最初のエントリを除いた数で上限を相互に抑える。
  // 【補足】現在のセッションの分は除外して数える（同じセッションでの再 --resume は同じ再開とみなすため）。
  const marker = readResumeMarker(out);
  const currentSessionId = process.env['QWEN_CODE_SESSION_ID']?.trim();
  const ledgerResumes = ledgerResumeCount(out, {
    excludeSessionId: currentSessionId,
  });
  const currentKey = currentSessionId?.toLowerCase();
  const markerResumes = marker.resumes.filter(
    (r) => r.sessionId.toLowerCase() !== currentKey,
  ).length;
  // Before reading anything through this tree's own pointer: `--resume`
  // coexists with the sandbox on the very lane it polices, and the tree it
  // reads is the one the previous run's containerized commands could write.
  // `status` REFRESHES THE INDEX, so a planted `core.fsmonitor` runs on the
  // host inside the very command that collects the ruling's evidence — the
  // attack does not need the resume to succeed. See `untrustedGitfile`.
  // REFUSE TO FRESH, not refuse to crash. Throwing here propagates out of
  // `runFetchPr`, the enclosing catch rolls the lease back and re-throws, and
  // `cleanStale` — the thing that would REMOVE the planted tree — is never
  // reached. That contradicts what this file, the `--resume` describe and the
  // docs all promise: the flag never fails a run that could start over. So
  // this returns a refusal like every other one, the fresh path runs, and the
  // planted tree is swept on the way.
  //
  // 日本語
  // このツリー自身のポインタ（.git ファイル）を通して何かを読む前に確認する。`--resume` は、まさに取り締まる対象の
  // レーンでサンドボックスと共存しており、読むツリーは前回の実行のコンテナ内コマンドが書き込めたものである。
  // `status` は「インデックスを更新する」ので、仕込まれた `core.fsmonitor` は判定の証拠を集めるコマンドの中で
  // ホスト上で実行されてしまう（攻撃は resume が成功する必要すらない）。`untrustedGitfile` を参照。
  // クラッシュではなく「新規実行に回す拒否」にする。ここで例外を投げると `runFetchPr` の外へ伝播し、
  // 外側の catch がリースをロールバックして再送出し、仕込まれたツリーを「削除する」はずの `cleanStale` に
  // 到達しない。それはこのファイル、`--resume` の説明、ドキュメントのすべてが約束する
  // 「やり直せる実行をこのフラグが失敗させることはない」に反する。そのため他と同様に拒否を返し、
  // 新規経路が走り、その途中で仕込まれたツリーが掃除される。
  if (untrustedGitfile(wt) !== null) {
    return {
      resumed: false,
      reason: 'worktree-untrusted',
      priorFetchedSha: null,
    };
  }
  // `--porcelain` prints nothing on a clean tree; a null (the command could
  // not run) is treated as dirty. `--untracked-files=normal` explicitly, so
  // a `status.showUntrackedFiles=no` tuning cannot hide residue that is not
  // in the PR. `core.fsmonitor` inert here too: the gate above proves the
  // pointer, this proves the command cannot be turned into an execution even
  // if some future path reaches it ungated.
  //
  // 日本語
  // `--porcelain` はクリーンなツリーでは何も出力しない。null（コマンドが実行できなかった）は「汚れている」として扱う。
  // `--untracked-files=normal` を明示するので、`status.showUntrackedFiles=no` の設定で PR に含まれない残骸を
  // 隠すことはできない。ここでも `core.fsmonitor` を無効化する。上のゲートはポインタの安全性を証明し、
  // こちらは将来の経路がゲートなしで到達してもこのコマンドが任意実行に変えられないことを保証する。
  const status = gitOpt(
    '-c',
    'core.fsmonitor=',
    '-C',
    wt,
    'status',
    '--porcelain',
    '--untracked-files=normal',
  );
  const ruling = assessResume(prev, {
    prNumber,
    worktreeHeadSha: gitOpt('-C', wt, 'rev-parse', 'HEAD'),
    worktreeClean: status === null ? null : status.trim() === '',
    diffSha256OnDisk: sha256OfFile(tmpFile(`pr-${prNumber}`, 'diff.txt')),
    liveHeadSha,
    resumeCount: Math.max(markerResumes, ledgerResumes),
    requestedEffort: args.effort ?? null,
    runningModelId: roundModelIdFrom(process.env),
  });
  if (!ruling.ok) {
    return {
      resumed: false,
      reason: ruling.reason,
      priorFetchedSha:
        prev !== null && typeof prev.fetchedSha === 'string'
          ? prev.fetchedSha
          : null,
    };
  }

  // Budget hygiene: the continuation runs under a fresh deadline (CI
  // recomputes its epoch per attempt; a plan-recorded wall restarts from the
  // new session's ledger entry), so a time-budget stop is the dead attempt's,
  // not this run's, and is cleared.
  // A round-cap stop is about rounds, not time — it is the trusted CLI's own
  // record that the audit reached its round cap, so it stands, and the round
  // stamps stay with it (the pricers read only this attempt's stamps, so a
  // new session never prices the death gap from them). Any other stop is
  // cleared with the stamps: a SAME-session resume continues the attempt,
  // and there the span from the dead attempt's last stamp to the
  // continuation's first admission would still cross the death gap and
  // price a round at hours; without the stamps the gate falls back to its
  // conservative constant.
  //
  // 日本語
  // 予算の後始末: 続行は新しい期限の下で走る（CI は試行ごとに epoch を再計算し、プランに記録された制限時間は
  // 新しいセッションの台帳エントリから再スタートする）ので、時間予算による停止は死んだ試行のものであって
  // この実行のものではなく、クリアする。
  // ラウンド上限による停止は時間ではなくラウンド数の話で、監査がラウンド上限に達したことを示す信頼できる
  // CLI 自身の記録なので残し、ラウンドの刻印もそのまま残す（コスト見積もりはこの試行の刻印しか読まないので、
  // 新しいセッションがそこから中断の空白時間を見積もることはない）。それ以外の停止は刻印と一緒にクリアする。
  // 「同じ」セッションでの resume は試行を続行するので、死んだ試行の最後の刻印から続行の最初の承認までの間隔が
  // 中断の空白をまたぎ、1 ラウンドを数時間と見積もってしまうからである。刻印がなければゲートは保守的な定数にフォールバックする。
  const stop = readBudgetStop(out);
  const roundCapStands = stop !== null && stop.cause === 'round-cap';
  if (stop !== null && !roundCapStands) {
    clearBudgetStop(out);
  }
  if (!roundCapStands) {
    clearRoundStamps(out);
  }
  appendRunSession(out);
  recordResume(out);
  // The wall a continuation runs under dates from THIS session's ledger
  // entry; `appendRunSession` is bookkeeping that never throws, so say when
  // it did not land — the wall then dates from the first attempt, and the
  // note below says how much of it is left, or that it has run out, before
  // the fan-out is spent on a round the builder will refuse. (A session id
  // is always set here: the lease identity check above refuses to run
  // without one, so a missing entry is a ledger that did not take, never
  // a shell that keeps none.) Only where a plan wall would date from the
  // entry: a plan without one, or a run the environment's epoch bounds,
  // has no wall to date, and the note would contradict the one after it.
  //
  // 日本語
  // 続行が従う制限時間は「この」セッションの台帳エントリから数える。`appendRunSession` は例外を投げない
  // 帳簿付けなので、記録されなかったときはその旨を伝える。その場合、制限時間は最初の試行から数えられ、
  // 下の通知が残り時間（または使い切ったこと）を伝える。ビルダーが拒否するラウンドに展開を浪費する前に知らせるためである。
  // （ここでは常にセッション ID が設定されている。上のリースの識別チェックは ID なしでは実行を拒否するので、
  // エントリがないのは台帳への記録が失敗したことを意味し、記録を持たないシェルではない。）
  // プランの制限時間がエントリから数えられる場合だけ出す。制限時間のないプランや、環境の epoch が上限を決める
  // 実行には数えるべき制限時間がなく、この通知は次の通知と矛盾してしまう。
  if (
    recordedPlanDeadline(out) !== null &&
    !envDeadlineInForce(process.env) &&
    currentSessionEntry(out, process.env) === null
  ) {
    writeStderrLine(
      'fetch-pr: the run-session ledger did not record this attempt, so ' +
        "the plan's wall dates from the first attempt, not from now.",
    );
  }
  const inherited = describeResumedWall(process.env, out);
  if (inherited !== null) writeStderrLine(`fetch-pr: ${inherited}`);
  // The plan is not rewritten on resume, so a `--deadline` passed now cannot
  // land in it; say so — and say what the plan actually holds, read from the
  // plan alone, rather than assert a wall it may never have recorded.
  // 日本語: resume ではプランを書き直さないので、今渡された `--deadline` はプランに入らない。その旨を伝え、
  // 記録されていないかもしれない制限時間を断言するのではなく、プランだけから読んだ実際の内容を伝える。
  if (parseDeadlineOption(args.deadline) !== 'default') {
    const recorded = recordedPlanDeadline(out);
    const minutes = recorded === null ? '' : minutesText(recorded.seconds);
    // "In force" the way the gates decide it — a finite, positive epoch —
    // not the presence of a string: a malformed value is no clock at all.
    // 日本語: 「有効」はゲートと同じ基準（有限で正の epoch）で判定し、文字列の有無では判定しない。不正な値は時計とみなさない。
    const epochInForce = envDeadlineInForce(process.env);
    writeStderrLine(
      'fetch-pr: --deadline is ignored on a resumed run — ' +
        (recorded === null
          ? epochInForce
            ? "the plan recorded no wall; the environment's epoch bounds " +
              'this continuation.'
            : 'the plan recorded no wall, so this continuation is bounded ' +
              'by the round cap alone.'
          : (recorded.source === 'flag'
              ? `the plan keeps the ${minutes}-minute wall its own ` +
                '--deadline recorded at capture.'
              : `the plan keeps the ${minutes}-minute default wall it ` +
                'recorded at capture.') +
            (epochInForce
              ? ' The environment exports an epoch, which takes precedence ' +
                'while it stands.'
              : '')),
    );
  }
  // Read the marker back: `recordResume` deduplicates by session, so a
  // second `--resume` in the SAME session is the same resume, and deriving
  // the number from the pre-write count would announce attempt 2 for it.
  // 日本語: マーカーを読み戻す。`recordResume` はセッション単位で重複を除くので、「同じ」セッションでの 2 回目の
  // `--resume` は同じ再開である。書き込み前の件数から番号を導くと、それを試行 2 と告げてしまう。
  const attempt = Math.max(1, readResumeMarker(out).resumes.length);
  // `restartsSpent` is the resume marker's ONE consumer beyond idempotency:
  // the resumed session initialises Step 7's once-per-review restart bound
  // from it — without a reader here, the recorded restart would silently
  // reset on every resume. `effort` names the level the continuation is
  // pinned to (the plan's, deliberately untouched), so a continuation never
  // silently runs at a level the caller did not expect.
  //
  // 日本語
  // `restartsSpent` は冪等性以外でのマーカーの「唯一の」消費者である。再開したセッションは Step 7 の
  // 「レビューごとに 1 回まで」の再起動上限をここから初期化する。ここで読まなければ、記録された再起動は
  // resume のたびに黙ってリセットされてしまう。`effort` は続行が固定される水準（プランのもので、意図的に変更しない）を
  // 示すので、続行が呼び出し側の予期しない水準で黙って走ることはない。
  // 【補足】この JSON 1 行が stdout に出る再開時の機械向け契約で、LLM（スキル）がこれを読んで続行する。
  const pinnedEffort =
    prev !== null && typeof prev.effort === 'string' && prev.effort !== ''
      ? prev.effort
      : 'high';
  writeStdoutLine(
    JSON.stringify({
      resumed: true,
      resumeAttempt: attempt,
      restartsSpent: marker.restarts.length,
      effort: pinnedEffort,
      out,
    }),
  );
  writeStderrLine(
    `Resumed PR #${prNumber} review (resume ${attempt} of ${RESUME_MAX}): ` +
      `worktree, plan and the interrupted attempt's agent evidence are reused; ` +
      `the report at ${out} is unchanged, and the run continues at its ` +
      `recorded effort (${pinnedEffort}).`,
  );
  return { resumed: true };
}

// 【補足】fetch-pr の本体。fetchPrCommand.handler から呼ばれる。大まかな流れ:
//   1. 引数の検証（PR 番号、owner/repo、--deadline）
//   2. 起動ディレクトリの信頼性チェックと一時ディレクトリ確保
//   3. ワークツリーのリース（排他ロック）取得。以降の失敗では catch でリースをロールバック
//   4. プラットフォーム（GitHub / Aone）の判定と認証、--resume なら tryResume() で続行を試みる
//   5. 古いワークツリーの掃除 → PR head の fetch → メタデータ取得 → ワークツリー作成 → merge-base 解決
//   6. 差分の取得、--since の増分スコープ判定、プラン作成とレポート JSON の書き出し
// 【補足】async 関数は Promise を返す（Java の CompletableFuture に相当）。呼び出し側は await で完了を待つ。
async function runFetchPr(args: FetchPrArgs): Promise<void> {
  // Sampled HERE, at the start of the round: see `reviewModelId`.
  // 日本語: ラウンドの開始時点である「ここ」で取得する。`reviewModelId` を参照。
  const roundModelId = roundModelIdFrom(process.env);
  // 【補足】分割代入で別名を付けている（`pr_number: prNumber` は args.pr_number を prNumber という変数に入れる）。
  const { pr_number: prNumber, owner_repo: ownerRepo, remote, out } = args;

  // The lease gate below only engages `pr-\d+` targets, but `cleanStale`
  // destroys `worktreePath(prNumber)` for ANY input (`path.join` even
  // normalizes `'5/.'` onto PR 5's tree). Refuse every other shape before the
  // gate, or a malformed number sails past it lease-less and deletes a live
  // holder's state — #9205 with the lock never engaged. Same check, same
  // message shape, as the sibling commands.
  //
  // 日本語
  // 下のリースゲートは `pr-\d+` 形式の対象にしか働かないが、`cleanStale` は「どんな」入力でも
  // `worktreePath(prNumber)` を破壊する（`path.join` は `'5/.'` すら PR 5 のツリーに正規化する）。
  // ゲートの前にそれ以外の形をすべて拒否しないと、不正な番号がリースなしでゲートをすり抜け、
  // 動作中の保持者の状態を削除してしまう（ロックが効かないままの #9205）。兄弟コマンドと同じチェック・同じメッセージ形式。
  if (!/^\d+$/.test(prNumber) || Number(prNumber) <= 0) {
    throw new Error(
      `fetch-pr: pr_number must be a positive integer, got ${JSON.stringify(prNumber)}`,
    );
  }

  if (ownerRepo.indexOf('/') < 0) {
    throw new Error('owner_repo must look like "owner/repo"');
  }
  // A malformed or too-short --deadline is a usage error, and it must fail
  // here with the other argument checks — before detection, auth, and the
  // worktree lease — not at the plan write after all of that: both bars,
  // the env-free floor and this shell's pricing. The same validation runs
  // again inside `captureDeadline`; it is pure given the environment. A
  // `--resume` skips the shell bar here: the flag is ignored on a resumed
  // plan, and a resume that falls through to a fresh capture meets that bar
  // right after the fallthrough is ruled, before anything is destroyed.
  //
  // 日本語
  // 不正な、または短すぎる --deadline は使い方の誤りであり、ここで他の引数チェックと一緒に失敗させなければならない。
  // 検出・認証・ワークツリーのリースの後、プランを書く時点で失敗させてはならない。基準は 2 つ
  // （環境に依存しない下限と、このシェルでのコスト見積もり）。同じ検証が `captureDeadline` 内でも再度走るが、
  // 環境が同じなら純粋である。`--resume` のときはここでシェル側の基準を省く。再開したプランではこのフラグは
  // 無視されるし、新規取得にフォールバックした resume は、フォールバックが決まった直後、何かを破壊する前にその基準に当たる。
  validateDeadlineFlag(process.env, args.deadline, {
    shellPriced: !args.resume,
  });
  // Validate before coercing: Number('1e3') is 1000, so an unvalidated token
  // would fetch a DIFFERENT PR's head while the ref/worktree/report all carry
  // the caller's label. `[1-9]` also rejects `0` (no PR zero — the message
  // promises a POSITIVE integer, and admitting it ran detection, auth, and a
  // worktree lease before dying at the fetch) and leading zeros (the label
  // would not round-trip through Number). The skill path is guarded by
  // parse-args' digit grammar; this is the direct-CLI surface.
  //
  // 日本語
  // 数値変換の前に検証する。Number('1e3') は 1000 になるので、検証しないトークンは ref・ワークツリー・レポートが
  // すべて呼び出し側のラベルを持ったまま「別の」PR の head を取得してしまう。`[1-9]` は `0` も拒否する
  // （PR 0 は存在しない。メッセージは「正の」整数を約束しており、受け入れると検出・認証・ワークツリーのリースを
  // 実行した後で fetch で失敗していた）。先頭ゼロも拒否する（ラベルが Number を往復しても元に戻らない）。
  // スキル経由は parse-args の数字文法で守られており、こちらは CLI を直接使う場合の防御である。
  if (!/^[1-9]\d*$/.test(prNumber)) {
    throw new Error(
      `pr_number must be a positive integer, got ${JSON.stringify(prNumber)}`,
    );
  }

  const ref = reviewBranch(prNumber);
  const wt = worktreePath(prNumber);

  // BEFORE the first git command of the run, not at step 4. Every git
  // invocation this command makes without an explicit `-C` — `cleanStale`'s
  // `worktree remove --force`, step 2's `git fetch`, the branch rollbacks —
  // discovers its repository from `process.cwd()`, and in the nested geometry
  // `mountRootFor` documents (a review running inside another review's
  // worktree) that launch directory sits inside the outer review's read-write
  // mount: the outer PR's containerized build can rewrite the pointer git
  // resolves here. `git fetch` through a rewritten pointer loads the planted
  // repository's transport config — `core.sshCommand`, `remote.*.uploadpack`,
  // a `url.*.insteadOf` rewrite — and runs it on the host. Gating only the
  // `worktree add` at step 4 left every command before it resolving through
  // exactly the pointer the gate exists to distrust.
  //
  // Kept at this call site even though `lib/git`'s wrappers now ask the same
  // question (see `assertTrustedLaunchDir`), because this command changes
  // state that is NOT a git call before it makes one: the lease read and the
  // lease write both land before `cleanStale`, and a run that registers a
  // lease and then dies at the first git command has taken the lock for
  // nothing. The ordering test pins exactly that — no lease read, no sweep,
  // no git call.
  //
  // A throw, not a refusal-to-fresh like the `--resume` gate's: that one can
  // fall back because the fresh path is the safe one, and here the fresh path
  // is what has been poisoned. There is no command left to run in a
  // repository this process cannot locate honestly — `cleanStale` would sweep
  // through the same pointer.
  //
  // Says nothing outside a mount (`mountRootFor` answers null), so an ordinary
  // `qwen review` from a normal checkout never reaches the question.
  //
  // 日本語
  // 手順 4 ではなく、この実行の最初の git コマンドの「前」に確認する。このコマンドが明示的な `-C` なしで行う
  // すべての git 呼び出し（`cleanStale` の `worktree remove --force`、手順 2 の `git fetch`、ブランチの
  // ロールバック）は `process.cwd()` からリポジトリを探す。`mountRootFor` が説明する入れ子の配置
  // （別のレビューのワークツリー内で動くレビュー）では、起動ディレクトリは外側のレビューの読み書き可能な
  // マウント内にあり、外側の PR のコンテナ内ビルドが、ここで git が解決するポインタを書き換えられる。
  // 書き換えられたポインタ経由の `git fetch` は、仕込まれたリポジトリの転送設定（`core.sshCommand`、
  // `remote.*.uploadpack`、`url.*.insteadOf` の書き換え）を読み込み、ホスト上で実行してしまう。
  // 手順 4 の `worktree add` だけをゲートしても、それより前のすべてのコマンドはまさにゲートが疑うべき
  // ポインタを通して解決していた。
  //
  // `lib/git` のラッパーが今は同じ問いを発する（`assertTrustedLaunchDir` 参照）にもかかわらずここに残すのは、
  // このコマンドが git 呼び出しの前に git 以外の状態を変えるからである。リースの読み込みと書き込みはどちらも
  // `cleanStale` より前に行われ、リースを登録してから最初の git コマンドで死ぬ実行は無駄にロックを取ってしまう。
  // 順序のテストはまさにそれ（リース読み込みなし、掃除なし、git 呼び出しなし）を固定している。
  //
  // `--resume` のゲートのような「新規経路に回す拒否」ではなく例外を投げる。あちらは新規経路が安全なので
  // フォールバックできるが、ここでは新規経路こそが汚染されている。このプロセスが正直に特定できないリポジトリで
  // 実行してよいコマンドは残っていない（`cleanStale` も同じポインタを通して掃除してしまう）。
  //
  // マウントの外では何も言わない（`mountRootFor` は null を返す）ので、通常のチェックアウトからの普通の
  // `qwen review` がこの問いに達することはない。
  const launchUntrusted = untrustedRepositoryFrom(process.cwd());
  if (launchUntrusted !== null) {
    throw new Error(
      `refusing to review PR #${prNumber} from this directory: ` +
        `${launchUntrusted}. Every git command below — the stale-worktree ` +
        `sweep, the PR fetch, the worktree creation — would resolve through ` +
        `that pointer and run whatever the repository it names configures. ` +
        `Run the review from a checkout outside the review temp dir.`,
    );
  }

  // The scratch directory, refused outright when the workspace redirected
  // it — before the worktree, the diff and the plan land there (see
  // `ensureReviewTmpDir`). AFTER the launch-directory gate, not ahead of it:
  // the guard lists the index (`gitRaw`) and creates `.qwen/tmp`, and the gate
  // above promises that no git call and no state change precedes it. The
  // wrapper would refuse the listing on its own, but the guard's `catch`
  // rewords that refusal as a listing failure, and outside a repository it
  // goes on to create the directory. BEFORE the lease gate: the lease no
  // longer lives under `.qwen/tmp`, but a round that cannot write its side
  // files must not take the lock either.
  //
  // 日本語
  // 作業用（scratch）ディレクトリ。ワークスペースがリダイレクトしていれば、ワークツリー・差分・プランがそこに
  // 置かれる前に即座に拒否する（`ensureReviewTmpDir` 参照）。起動ディレクトリのゲートより「後」で、前ではない。
  // このガードはインデックスを一覧（`gitRaw`）し `.qwen/tmp` を作成するが、上のゲートは git 呼び出しも
  // 状態変更もそれより前に起きないと約束しているからである。ラッパー単独でも一覧を拒否するが、ガードの
  // `catch` はその拒否を一覧の失敗と言い換え、リポジトリの外ではそのままディレクトリを作成してしまう。
  // リースゲートより「前」: リースはもう `.qwen/tmp` の下にはないが、補助ファイルを書けないラウンドがロックを取ってもいけない。
  ensureReviewTmpDir('fetch-pr');

  // The lease is also a lock. The worktree path is fixed per PR number, so
  // the stale-clean below would remove a worktree ANOTHER session is actively
  // reviewing — that is precisely how #9205 destroyed a round-4 review mid-run.
  // Refuse before touching anything; the refusal must precede both the lease
  // write and `cleanStale`, because a fetch-pr that fails AFTER either one
  // has still clobbered the holder's lease and state. Same-session re-fetches
  // (drift restarts, later rounds of a multi-prompt review) pass: ownership
  // is per session, not per prompt.
  //
  // 日本語
  // リースはロックでもある。ワークツリーのパスは PR 番号ごとに固定なので、下の古いワークツリー掃除は
  // 「別の」セッションがレビュー中のワークツリーを削除しかねない。#9205 はまさにそうしてラウンド 4 のレビューを
  // 実行途中で破壊した。何かに触れる前に拒否する。拒否はリースの書き込みと `cleanStale` の両方より前でなければならない。
  // どちらかの後で失敗した fetch-pr でも、保持者のリースと状態をすでに壊しているからである。
  // 同じセッションからの再取得（head ずれによる再起動、複数プロンプトにまたがるレビューの後続ラウンド）は通す。
  // 所有権はプロンプト単位ではなくセッション単位である。
  const leaseTarget = `pr-${prNumber}`;
  const sessionId = process.env['QWEN_CODE_SESSION_ID'];
  const promptId = process.env['QWEN_CODE_PROMPT_ID'];
  // The lease write no-ops without both ids, and a lease-less run builds
  // the whole review state unprotected — a later session passes the empty
  // gate and destroys it mid-run (#9205 again). Refuse before touching
  // anything: the fail-closed rule the gate applies to taking over a
  // lease applies to acquiring one too.
  //
  // 日本語
  // 両方の ID がないとリースの書き込みは何もしない。リースなしの実行はレビュー状態全体を無防備に作り、
  // 後続のセッションが空のゲートを通過して実行途中で破壊する（再び #9205）。何かに触れる前に拒否する。
  // ゲートがリースの引き継ぎに適用するフェイルクローズの規則は、リースの取得にも適用される。
  if (!sessionId || !promptId) {
    throw new Error(
      `fetch-pr: QWEN_CODE_SESSION_ID and QWEN_CODE_PROMPT_ID must both ` +
        `be set to register the review worktree lease. Run fetch-pr from ` +
        `a Qwen Code session (the /review skill sets both); without the ` +
        `lease nothing locks the shared worktree path against a ` +
        `concurrent session.`,
    );
  }
  const holder = readReviewWorktreeLeaseAt(process.cwd(), leaseTarget);
  if (holder && reviewLeaseHeldByAnotherSession(holder.lease)) {
    throw new Error(
      `PR #${prNumber} is already being reviewed by another session ` +
        `(session ${holder.lease.sessionId}). Same-PR reviews share one worktree ` +
        `path and cannot run concurrently, so this run refuses rather than ` +
        `destroy the other session's state. Wait for that session to finish ` +
        `— its cleanup releases the lease — or, only if that session is ` +
        `gone, delete ${holder.path} and ` +
        `re-run.`,
    );
  }
  // The lock above refuses any later session that finds another
  // session's lease, so one left behind by ANY failure after this point
  // would block every later review of this PR until deleted by hand.
  // Roll it back on every throw; the branch rollbacks stay where the
  // ref they remove is created.
  //
  // 日本語
  // 上のロックは他のセッションのリースを見つけた後続セッションをすべて拒否するので、この時点以降の「どんな」
  // 失敗で残ったリースも、手で削除するまでこの PR の後続レビューをすべて妨げてしまう。
  // 例外のたびにロールバックする。ブランチのロールバックは、削除対象の ref を作る場所に置いたままにする。
  try {
    // 0. Register the lease. Inside the rollback so a failed write
    //    (ENOSPC, lost acquire race) cannot escape the catch; the
    //    rollback's removal is safe when nothing was written.
    // 日本語: 0. リースを登録する。ロールバックの try の内側に置くので、書き込み失敗（ENOSPC、取得競争での敗北）も
    //    catch から逃れられない。何も書かれていなくてもロールバックの削除は安全である。
    createReviewWorktreeLease({
      sessionId,
      promptId,
      target: leaseTarget,
      repositoryRoot: process.cwd(),
      worktreePath: wt,
      branch: ref,
    });

    // Select the platform from the remote under review (falling back to the
    // cwd clone's origin), so an Aone clone fetches the Aone ref via a1
    // while a GitHub clone keeps `pull/<n>/head` via gh. Trim the host:
    // isAoneHost does not trim, and a padded `--host` would silently drop
    // to GitHub here. Runs INSIDE the lease gate: the refusal above must
    // precede every call this command makes — the detection probe included
    // — and a detection/auth failure rolls the lease back through the catch.
    //
    // 日本語
    // レビュー対象のリモートからプラットフォームを選ぶ（なければ cwd のクローンの origin にフォールバック）。
    // Aone のクローンは a1 経由で Aone の ref を、GitHub のクローンは gh 経由で `pull/<n>/head` を取得する。
    // ホスト名はトリムする。isAoneHost はトリムしないので、空白付きの `--host` はここで黙って GitHub 扱いに落ちてしまう。
    // リースゲートの「内側」で実行する。上の拒否はこのコマンドが行うすべての呼び出し（検出のプローブを含む）より前でなければならず、
    // 検出・認証の失敗は catch を通してリースをロールバックする。
    let remoteUrl: string | undefined;
    try {
      remoteUrl = git('remote', 'get-url', remote).trim();
    } catch {
      remoteUrl = undefined;
    }
    const platform = getPlatformReader({ remoteUrl, host: args.host?.trim() });
    platform.ensureAuthenticated();

    // A `--resume` rules before any destructive step: a continuation must
    // reach neither the cleanup below (the worktree is the state being
    // resumed) nor the plan write (its mtime is the run epoch). Platform
    // detection above is non-destructive and gives the resume probe's forge
    // read its auth. The lease already covers the resumed run — a
    // continuation keeps working in this worktree after this command
    // returns, and cleanup releases the lease with the rest. A refused
    // resume falls through to the fresh path and announces why; head
    // movement is recorded AFTER the fresh plan lands, so the marker entry
    // postdates the new epoch.
    //
    // 日本語
    // `--resume` は破壊的な手順より前に判定する。続行は下の掃除（ワークツリーこそ再開する状態）にも
    // プランの書き込み（その mtime が実行開始時刻）にも到達してはならない。上のプラットフォーム検出は
    // 非破壊的で、resume のプローブがフォージを読むための認証を与える。リースはすでに再開後の実行もカバーしている
    // （続行はこのコマンドが戻った後もこのワークツリーで作業を続け、cleanup が他と一緒にリースを解放する）。
    // 拒否された resume は新規経路にフォールバックしてその理由を告げる。head の移動は新しいプランが書かれた「後」に
    // 記録するので、マーカーのエントリは新しい epoch より後の日時になる。
    let resumeRefusal: ResumeRefusal | null = null;
    let priorFetchedSha: string | null = null;
    if (args.resume) {
      const outcome = tryResume(args, wt, platform);
      if (outcome.resumed) {
        // A continuation returns before the resolution that records the
        // host-side merge base, and the lease acquisition above has already
        // dropped the anchor (on purpose — see `createReviewWorktreeLease`).
        // Without putting it back, every resumed review had no anchor and
        // `base-tree` refused for the rest of it. The value restored is the
        // lease's own prior, never the report or the plan.
        //
        // 日本語
        // 続行は、ホスト側の merge base を記録する解決処理より前に戻る。そして上のリース取得はすでにアンカーを
        // 落としている（意図的。`createReviewWorktreeLease` 参照）。戻さなければ、再開したレビューはすべて
        // アンカーを持たず、`base-tree` が残りの間ずっと拒否していた。復元する値はリース自身の以前の値であって、
        // レポートやプランの値ではない。
        restoreReviewWorktreeLeaseMergeBase(
          process.cwd(),
          leaseTarget,
          sessionId,
        );
        return;
      }
      // The fresh review that follows WILL record the flag, so the shell bar
      // the resume check skipped is owed now — before the stale worktree is
      // destroyed and the head fetched, not at the plan write after them —
      // and before the two lines below, which promise a fresh review (the
      // stdout one is a machine contract: "the report at --out is new").
      //
      // 日本語
      // この後の新規レビューはフラグを「記録する」ので、resume の判定で省いたシェル側の基準を今満たさなければならない。
      // 古いワークツリーを破壊し head を取得する前（その後のプラン書き込み時ではなく）、かつ新規レビューを約束する
      // 下の 2 行の前である（stdout の方は「--out のレポートは新しい」という機械向けの契約）。
      try {
        validateDeadlineFlag(process.env, args.deadline);
      } catch (err) {
        throw new TypeError(
          `Cannot resume PR #${prNumber} (${outcome.reason}); the fresh ` +
            `review it falls through to refuses --deadline: ${(err as Error).message}`,
        );
      }
      resumeRefusal = outcome.reason;
      priorFetchedSha = outcome.priorFetchedSha;
      writeStdoutLine(
        JSON.stringify({ resumed: false, resumeRefused: outcome.reason }),
      );
      // The re-review guidance covers the refusals a re-review-after-update
      // actually reaches: head-moved when an interrupted attempt survived,
      // no-report when no state exists (a completed round cleaned up, a
      // first-ever --resume, or an unreadable report — the message does not
      // guess which), and worktree-gone when the report survived but the
      // attempt's worktree vanished (review R1-2/R1-3 on #15998). Every arm
      // carries the anchor condition the other surfaces carry; the
      // restart-cost sentence is printed where recordRestart actually runs
      // (after the plan write), never before the fact. Other refusals (dirty
      // worktree, tampered diff, effort/model mismatch) are interruption-
      // state problems, not re-review intent, and get no guidance.
      //
      // 日本語
      // 再レビューの案内は、「更新後の再レビュー」で実際に到達する拒否を対象にする: 中断した試行が残っているのに
      // head が動いた（head-moved）、状態が存在しない（no-report。完了したラウンドが片付けた、初めての --resume、
      // またはレポートが読めない。メッセージはどれかを推測しない）、レポートは残っているが試行のワークツリーが消えた
      // （worktree-gone。#15998 のレビュー R1-2/R1-3）。どの分岐も他の出力と同じアンカー条件を含む。再起動コストの文は
      // recordRestart が実際に走る場所（プラン書き込み後）で出し、事前には出さない。その他の拒否（汚れたワークツリー、
      // 改ざんされた差分、effort/モデルの不一致）は中断状態の問題であって再レビューの意図ではないので、案内は出さない。
      const reReviewTail =
        ' This fresh run IS the re-review — at high effort its incremental' +
        ' check scopes the delta when the recorded anchor survives. After' +
        ' future updates use a plain `/review <n>` without --resume.';
      const reReviewGuidance =
        outcome.reason === 'head-moved'
          ? ' The PR head moved since the interrupted run (new or rewritten' +
            ' commits).' +
            reReviewTail
          : outcome.reason === 'no-report'
            ? ' No resumable state was found.' +
              reReviewTail +
              ' This refusal costs nothing.'
            : outcome.reason === 'worktree-gone'
              ? " The interrupted attempt's worktree is gone while its report" +
                ' survived — nothing to continue.' +
                reReviewTail +
                ' This refusal costs nothing.'
              : '';
      writeStderrLine(
        `Cannot resume PR #${prNumber} (${outcome.reason}); starting a fresh review.` +
          reReviewGuidance,
      );
    }

    // 1. Clean any stale worktree / branch from an earlier run.
    // 日本語: 1. 以前の実行が残した古いワークツリー/ブランチを片付ける。
    cleanStale(prNumber);

    // 2. Fetch PR HEAD into a unique local ref. The refspec source is
    //    platform-specific: GitHub `pull/<n>/head`, Aone
    //    `refs/merge-requests/<global-id>/head`.
    // 日本語: 2. PR の HEAD を一意なローカル ref に取得する。refspec の取得元はプラットフォームごとに異なる
    //    （GitHub は `pull/<n>/head`、Aone は `refs/merge-requests/<global-id>/head`）。
    try {
      git(
        'fetch',
        remote,
        `${platform.fetchHeadRefSpec(Number(prNumber))}:${ref}`,
      );
    } catch (err) {
      throw new Error(
        `Failed to fetch PR #${prNumber} from remote "${remote}": ${(err as Error).message}`,
      );
    }
    // QUALIFIED: an unqualified `ref` resolves in refs/tags BEFORE
    // refs/heads, so a planted tag with the throwaway branch's name (fully
    // attacker-known, no pid here) would silently name the tag's commit as
    // the fetched head while the worktree shows the real one.
    // 日本語: 「修飾付き」で解決する。修飾なしの `ref` は refs/heads より「先に」refs/tags で解決されるので、
    // 使い捨てブランチと同名のタグ（名前は攻撃者に完全に既知で、ここには pid もない）を仕込まれると、
    // ワークツリーは本物を表示しているのに、取得した head としてそのタグのコミットを黙って指してしまう。
    const fetchedSha = git('rev-parse', `refs/heads/${ref}`);

    // 3. Fetch PR metadata via the platform. Cross-repo flag tells the LLM
    //    whether to switch into lightweight mode.
    // 日本語: 3. プラットフォーム経由で PR のメタデータを取得する。別リポジトリ（cross-repo）フラグは、
    //    LLM に軽量モードへ切り替えるべきかを伝える。
    let meta: PrMetadata;
    try {
      const fetchMeta = platform.getFetchMeta(Number(prNumber), ownerRepo);
      meta = {
        headRefName: fetchMeta.headRefName ?? prNumber,
        headRefOid: fetchMeta.headRefOid,
        baseRefName: fetchMeta.baseRefName,
        // Platforms without advertised stats (Aone) fill these from the
        // captured diff after step 5.
        // 日本語: 統計を公開しないプラットフォーム（Aone）は、手順 5 の後に取得した差分からこれらを埋める。
        additions: fetchMeta.additions ?? 0,
        deletions: fetchMeta.deletions ?? 0,
        changedFiles: fetchMeta.changedFiles ?? 0,
        isCrossRepository: fetchMeta.isCrossRepository,
        ...(fetchMeta.authorAssociation !== undefined
          ? { authorAssociation: fetchMeta.authorAssociation }
          : {}),
        body: fetchMeta.body,
      };
      // The base ref is server-controlled metadata reaching git's argv through
      // the base fetch below. The fetch probe passes `--`, but that only ends
      // OPTION parsing — validate ALLOWLIST-style, accepting only a plain
      // branch name (the twin of aone.fetchDiff's target guard, whose comment
      // names each admitted channel's wrong outcome: option spellings, `+`
      // force refspec, `src:dst` colon refspec, `HEAD`'s silent fetch + stale
      // clone-time symref merge-base, rev-parse metasyntax, the empty
      // string). A hostile platform value dies here with the metadata rolled
      // back, not inside a git invocation.
      //
      // 日本語
      // ベース ref はサーバーが制御するメタデータで、下のベース fetch を通して git の引数に届く。fetch プローブは
      // `--` を渡すが、それはオプション解析を終えるだけである。許可リスト方式で検証し、素のブランチ名だけを受け入れる
      // （aone.fetchDiff のターゲットガードの双子。そのコメントが各経路の誤った結果を挙げている: オプション表記、
      // `+` の強制 refspec、`src:dst` のコロン refspec、`HEAD` の黙った fetch と古いクローン時のシンボリック ref での
      // merge-base、rev-parse のメタ構文、空文字列）。敵対的なプラットフォームの値は git 呼び出しの中ではなく、
      // メタデータをロールバックしてここで失敗する。
      if (!isPlainBranchName(meta.baseRefName)) {
        throw new Error(
          `refusing base ref ${JSON.stringify(meta.baseRefName)} from the ` +
            `platform metadata — not a plain branch name`,
        );
      }
    } catch (err) {
      // Roll back the fetched ref so the next run starts clean — through the
      // gated wrapper, for the reason `cleanStale` gives.
      // 日本語: 次の実行がまっさらに始まるよう、取得した ref をロールバックする。`cleanStale` で述べた理由で、ゲート付きラッパー経由で行う。
      gitOpt('branch', '-D', ref);
      throw new Error(
        `Failed to fetch PR #${prNumber} metadata: ${(err as Error).message}`,
      );
    }
    // Aone does not advertise diff stats; compute them from the captured diff
    // once it exists. Tracked so the recomputed numbers replace the zeros.
    // 日本語: Aone は差分統計を公開しないので、取得した差分ができたらそこから計算する。再計算した数値で 0 を置き換えるため、フラグで追跡する。
    const needsLocalStats = platform.kind !== 'github';

    // 4. Create the ephemeral worktree.
    //
    // Asked a SECOND time, immediately before the write. The hoisted gate at
    // the top of this function is what keeps the fetch and the sweep from
    // running through a poisoned pointer; this one narrows the window between
    // that answer and the checkout `worktree add` performs, which is the step
    // that executes a planted filter. Neither closes the TOCTOU window a
    // same-user writer has — `scratch-tree` documents the same residual — and
    // one spawn is a cheap price for making the window one function long
    // instead of one command long.
    //
    // The pointer it judges is the LAUNCH directory's, not the new tree's:
    // `git()` sets no cwd, so `worktree add` finds the repository from
    // `process.cwd()`. Gating `wt`'s OWN pointer would be a no-op — a tree
    // that does not exist yet has no pointer to distrust.
    //
    // OUTSIDE the try, because the catch below is a rollback. Thrown from
    // inside, the refusal was caught by the path that deletes the fetched ref,
    // and `branch -D` is a reference-transaction hook channel: the gate said
    // "do not resolve through this pointer" and its own refusal immediately
    // did, running the plant's hooks and then reporting the run as `Failed to
    // create worktree at …` — indistinguishable from an infrastructure
    // failure. Outside, it propagates to the lease rollback, which spawns no
    // git at all, and reaches the user unmangled.
    //
    // 日本語
    // 4. 一時的なワークツリーを作成する。
    //
    // 書き込みの直前に「2 回目」の確認を行う。この関数の先頭に引き上げたゲートは、fetch と掃除が汚染された
    // ポインタを通して走るのを防ぐ。こちらは、その答えと `worktree add` が行うチェックアウト（仕込まれたフィルターを
    // 実行する手順）との間の時間窓を狭める。どちらも同じユーザーによる書き込みの TOCTOU 窓は閉じられない
    // （`scratch-tree` も同じ残存リスクを記載している）が、1 回のプロセス起動は、窓を 1 コマンド分ではなく
    // 1 関数分にするための安い代償である。
    //
    // 判定するポインタは新しいツリーのものではなく「起動ディレクトリ」のものである。`git()` は cwd を設定しないので、
    // `worktree add` は `process.cwd()` からリポジトリを探す。`wt` 自身のポインタをゲートしても意味がない
    // （まだ存在しないツリーには疑うべきポインタもない）。
    //
    // try の「外」に置く。下の catch はロールバックだからである。内側で投げると、拒否は取得した ref を削除する
    // 経路に捕まり、`branch -D` は reference-transaction フックの経路である。ゲートが「このポインタを通して解決するな」
    // と言った直後に、その拒否自身がそれを行い、仕込まれたフックを実行したうえで `Failed to create worktree at …`
    // と報告していた（インフラ障害と区別がつかない）。外側なら、git を一切起動しないリースのロールバックへ伝播し、
    // 歪められずに利用者へ届く。
    const freshUntrusted = untrustedRepositoryFrom(process.cwd());
    if (freshUntrusted !== null) {
      throw new Error(
        `refusing to create a review worktree: ${freshUntrusted}`,
      );
    }
    // The DESTINATION itself, and its ancestors (R27-9): `cleanStale` is not
    // proof the path of `wt` is real — `releaseWorktree` DECLINES the sweep
    // when a symlink sits at an ancestor (`git.ts`), prints a line, and
    // leaves the link standing. `mkdirSync(dirname(wt))` would then create
    // THROUGH the link and `git worktree add wt ref` would create and check
    // out the PR's code at the link's target — outside the review temp dir,
    // where `mountRootFor` answers null and the build/test phase runs
    // unsandboxed in a directory the planter chose. Outside the rollback try
    // for the same reason as the gate above.
    //
    // The walk starts AT `wt`, not at its parent. A link at the leaf is the
    // cheaper plant of the two: `releaseWorktree` unlinks one it can reach,
    // but `cleanStale` only WARNS when that release reports `freed: false`
    // (an EACCES on `.qwen/tmp` is enough) and runs on to here, and `git
    // worktree add` through a leaf link creates and checks out at the link's
    // target — measured on git 2.43, exit 0 with the tree in the external
    // directory. `redirectedAncestor` lstats its first component before any
    // stop test, so asking at the leaf adds it to the same walk at no cost:
    // a real directory or an absent path there is not a link, and the walk
    // proceeds to the ancestors exactly as before.
    //
    // 日本語
    // 作成先そのものとその祖先（R27-9）。`cleanStale` は `wt` のパスが本物である証明にはならない。
    // 祖先にシンボリックリンクがあると `releaseWorktree` は掃除を「辞退」し（`git.ts`）、1 行出力してリンクを残す。
    // すると `mkdirSync(dirname(wt))` はリンクを「通って」作成し、`git worktree add wt ref` はリンク先に PR の
    // コードを作成・チェックアウトしてしまう。そこはレビュー用一時ディレクトリの外で、`mountRootFor` は null を返し、
    // ビルド/テスト段階は仕込んだ者が選んだディレクトリでサンドボックスなしに走る。上のゲートと同じ理由で
    // ロールバックの try の外に置く。
    //
    // 走査は親ではなく `wt` 自身から始める。末端（leaf）のリンクは 2 つのうち安上がりな仕込み方である。
    // `releaseWorktree` は到達できるリンクは削除するが、その解放が `freed: false` を返すと（`.qwen/tmp` での
    // EACCES で十分）`cleanStale` は「警告するだけ」でここまで進み、末端のリンク越しの `git worktree add` は
    // リンク先に作成・チェックアウトする（git 2.43 で計測、終了コード 0 で外部ディレクトリにツリーができる）。
    // `redirectedAncestor` は停止判定の前に最初の要素を lstat するので、末端から問えば追加コストなしで同じ走査に入る。
    // 本物のディレクトリや存在しないパスはリンクではなく、走査はこれまでどおり祖先へ進む。
    const wtRedirected = redirectedAncestor(resolve(wt));
    if (wtRedirected !== null) {
      throw new Error(
        `refusing to create a review worktree at ${wt}: ${wtRedirected} is ` +
          `a symlink, so the create and checkout would land wherever it ` +
          `points — outside the review temp dir. Remove the link and re-run.`,
      );
    }
    try {
      mkdirSync(dirname(wt), { recursive: true });
      git('worktree', 'add', wt, ref);
    } catch (err) {
      gitOpt('branch', '-D', ref);
      throw new Error(
        `Failed to create worktree at ${wt}: ${(err as Error).message}`,
      );
    }

    // 5. Capture the diff to a file and partition it. The capture is decoded
    //    to UTF-8 text and written back as text, so a byte sequence that is
    //    not valid UTF-8 becomes U+FFFD — this file is READ, never applied:
    //    chunk agents read ranges out of it and `diffHashOf` hashes it. What
    //    the round trip does not do is normalise CRLF (that would rewrite
    //    every hunk of a CRLF file) or drop the trailing newline.
    //
    // 日本語
    // 5. 差分をファイルに保存して分割する。取得結果は UTF-8 テキストにデコードしてテキストとして書き戻すので、
    //    UTF-8 として不正なバイト列は U+FFFD になる。このファイルは「読む」だけで適用はしない（チャンク担当の
    //    エージェントが範囲を読み、`diffHashOf` がハッシュする）。この往復で行わないのは CRLF の正規化
    //    （CRLF ファイルのすべてのハンクを書き換えてしまう）と末尾改行の削除である。
    let mergeBaseSha: string | null;
    let baseFetchFailed: boolean;
    /** The merge-base probe threw: the surface, not the history. （merge-base プローブが例外を投げた。履歴ではなく git 側の問題） */
    let mergeBaseUnavailable = false;
    try {
      // 【補足】`({ a, b } = f())` は既存変数への分割代入。先頭の `(` がないと `{` がブロック文と解釈されるため括弧で囲む。
      ({ sha: mergeBaseSha, baseFetchFailed } = resolveMergeBase(
        remote,
        meta.baseRefName,
        // QUALIFIED — the head side is dwim-shadowable exactly like the
        // fetchedSha read above.
        // 日本語: 修飾付き。head 側も上の fetchedSha の読み込みとまったく同じく、推測解決（dwim）で影を差されうる。
        `refs/heads/${ref}`,
        gitProbe,
      ));
    } catch (err) {
      if (!(err instanceof GitUnavailable)) throw err;
      // An exit other than the deterministic "no common ancestor" — the
      // probe's exit split throws it. The round degrades like any base-less
      // one; the fetch result is lost in the throw, and with no sha and the
      // retryable reason stamped below, nothing rules on it.
      // 日本語: 決定的な「共通祖先なし」以外の終了で、プローブの終了コード分岐が投げたもの。ラウンドはベースなしの
      // 場合と同様に劣化する。fetch の結果は例外で失われ、sha がなく下で再試行可能な理由が刻まれるので、誰もこれで判定しない。
      mergeBaseSha = null;
      baseFetchFailed = false;
      mergeBaseUnavailable = true;
    }
    if (baseFetchFailed) {
      writeStderrLine(
        `WARNING: could not fetch ${remote}/${meta.baseRefName}. The merge-base ` +
          `is resolved from a possibly stale local ref, so the diff may not be ` +
          `the one under review.`,
      );
    }
    // Record the resolved merge base in the host-side lease, beside the
    // review-lease directory nothing mounts.
    //
    // `base-tree` builds and certifies the A/B's BASE side at this sha, and
    // the plan it reads is written into `.qwen/tmp` — the directory the
    // sandbox hands the reviewed code read-write, minutes before the first
    // `base-tree` ask exists. Without a host-side copy, the value the fence
    // pins is whatever the plan says at that first ask, and the pin then
    // authenticates the mount's choice against itself. With one, `base-tree`
    // refuses a plan that disagrees with what this capture actually
    // resolved. Not recorded when there is no merge base: `base-tree`
    // reports the A/B unavailable for that case on its own.
    //
    // Never fatal HERE — but not harmless either, and this comment used to
    // claim it was: `base-tree` now REFUSES when the lease carries no merge
    // base, because the alternative is the mount-writable plan being the sole
    // authority again. So a capture that cannot record it costs this review
    // its A/B lane, and the note `base-tree` prints says how to get it back
    // (re-run this command). Debug-logged rather than thrown, because the
    // fetch itself succeeded and failing the capture over this write would be
    // the worse trade.
    //
    // UNCONDITIONALLY when a merge base was resolved at all — the
    // `baseFetchFailed` half used to skip it, and that skip is what let a
    // PREVIOUS round's value survive in the lease and then AUTHENTICATE a
    // plan rewritten back to it. The anchor has to belong to the capture
    // that owns the plan, so a capture that resolved a (possibly stale)
    // merge base records it — together with the capture's own ruling that it
    // may be stale, which is what `base-tree` refuses the stale-base round
    // on. That ruling used to be read from `plan.baseFetchFailed` alone,
    // inside the mount, where the reviewed code could flip it to "fresh" and
    // have the anchor authenticate a stale base; see `mergeBaseStale`.
    //
    // 日本語
    // 解決した merge base を、何もマウントしないレビューリースのディレクトリにある、ホスト側のリースに記録する。
    //
    // `base-tree` は A/B 比較のベース側をこの sha でビルド・認証するが、読むプランは `.qwen/tmp` に書かれる。
    // そこはサンドボックスがレビュー対象コードに読み書き可能で渡すディレクトリで、しかも最初の `base-tree` の要求の
    // 数分前から存在する。ホスト側の写しがなければ、フェンスが固定する値は最初の要求時点でプランに書かれている値になり、
    // その固定はマウント側の選択をそれ自身で認証することになる。写しがあれば、`base-tree` はこの取得が実際に解決した値と
    // 一致しないプランを拒否する。merge base がないときは記録しない（その場合 `base-tree` は自分で A/B を利用不可と報告する）。
    //
    // ここでは決して致命的ではないが、無害でもない（以前のこのコメントは無害だと書いていた）。リースに merge base が
    // ないと `base-tree` は今は「拒否する」。そうしないとマウントから書き換え可能なプランが再び唯一の権威になるからである。
    // したがって記録できなかった取得はこのレビューの A/B レーンを失い、`base-tree` が出す通知が取り戻し方
    // （このコマンドの再実行）を伝える。fetch 自体は成功しており、この書き込みのために取得を失敗させる方が悪い取引なので、
    // 例外ではなくデバッグログにする。
    //
    // merge base を解決できたなら「無条件に」記録する。以前は `baseFetchFailed` の場合に省いていたが、その省略こそが
    // 「前の」ラウンドの値をリースに残し、その値に書き戻されたプランを「認証」させてしまった。アンカーはプランを所有する
    // 取得に属さなければならないので、（古いかもしれない）merge base を解決した取得はそれを記録する。それが古いかもしれない
    // という取得自身の判定も一緒に記録し、`base-tree` は古いベースのラウンドをそれで拒否する。その判定は以前はマウント内の
    // `plan.baseFetchFailed` だけから読んでいたので、レビュー対象コードがそれを「新しい」に反転させ、アンカーに古いベースを
    // 認証させることができた。`mergeBaseStale` を参照。
    if (mergeBaseSha !== null) {
      recordReviewWorktreeLeaseMergeBase(
        process.cwd(),
        leaseTarget,
        mergeBaseSha,
        sessionId,
        { stale: baseFetchFailed },
      );
    }
    const diffRel = tmpFile(`pr-${prNumber}`, 'diff.txt');
    let diffPath: string | null = null;
    let diffPathAbsolute: string | null = null;
    let diffSha256: string | null = null;
    let diffText = '';
    // Every knob user config could turn is pinned in `lib/diff-flags.ts`,
    // shared with `capture-local` so the two capture paths cannot drift into
    // producing diffs that parse differently. Null on a failed capture — the
    // callers distinguish "captured empty" from "could not capture". The
    // capture returns TEXT ONLY: publishing `diffPath` is the ACCEPTING
    // caller's decision, because `isEmptyDiff`'s invariant is that `diffPath`
    // is set only on a successful capture of the diff being judged — a
    // producer that published on every success leaked an empty delta's path
    // into the full-range judgment and recommended a live PR for closure on
    // an infrastructure state.
    //
    // 日本語
    // ユーザー設定で変えられるすべての項目は `lib/diff-flags.ts` で固定しており、`capture-local` と共有するので、
    // 2 つの取得経路が解析結果の異なる差分を生むようにずれることはない。取得失敗時は null（呼び出し側は
    // 「空を取得した」と「取得できなかった」を区別する）。取得処理は「テキストだけ」を返す。`diffPath` を公開するのは
    // 受け入れる呼び出し側の判断である。`isEmptyDiff` の不変条件は「`diffPath` は判定対象の差分の取得に成功したときだけ
    // 設定される」であり、成功のたびに公開する生成側は、空の差分（delta）のパスを全範囲の判定に漏らし、
    // インフラの状態を理由に生きている PR をクローズ推奨にしてしまった。
    // 【補足】readRange は `<left>..<fetchedSha>` の差分を生バイトで取得するローカル関数（アロー関数）。
    const readRange = (left: string): Buffer | null => {
      try {
        // BYTES, not text. `diffSha256` identifies the published diff for the
        // resume comparison, and a diff of a binary-adjacent or latin1 file
        // contains bytes that are not valid UTF-8: decoding first collapses
        // them onto U+FFFD, so the digest would no longer name what was
        // written. The decode happens where text is actually wanted.
        // 日本語: テキストではなく「バイト」。`diffSha256` は resume の比較で公開した差分を識別するが、バイナリに近い
        // ファイルや latin1 のファイルの差分は UTF-8 として不正なバイトを含む。先にデコードすると U+FFFD に潰れ、
        // ダイジェストが書いた内容を表さなくなる。デコードはテキストが本当に必要な場所で行う。
        return gitRaw(
          ...PINNED_DIFF_CONFIG,
          'diff',
          ...PINNED_DIFF_FLAGS,
          `${left}..${fetchedSha}`,
        );
      } catch (err) {
        writeStderrLine(`Failed to capture diff: ${(err as Error).message}`);
        return null;
      }
    };
    /**
     * Publish a range as THE reviewed diff — the file write and both paths.
     * False when the WRITE failed.
     *
     * The capture's try/catch used to cover the write too, so a full or
     * read-only tmp volume produced a diff-less report the round continued
     * from with disclosed partial coverage. Letting it throw instead killed
     * the command after the worktree existed and before any report was
     * written — the failure class the partition catch below calls out as one
     * that must not take the whole review with it.
     *
     * 日本語
     * ある範囲を「レビュー対象の差分」として公開する（ファイル書き込みと 2 つのパスの設定）。書き込みに失敗したら false。
     *
     * 以前は取得の try/catch が書き込みも覆っていたので、容量不足や読み取り専用の一時ボリュームでは差分なしの
     * レポートができ、ラウンドは部分的なカバー範囲を開示したうえで続行していた。代わりに例外を投げさせると、
     * ワークツリー作成後・レポート書き込み前にコマンドが死んでしまう。これは下の分割処理の catch が
     * 「レビュー全体を道連れにしてはならない」と指摘している種類の失敗である。
     */
    const publish = (bytes: Buffer): boolean => {
      try {
        writeFileSync(diffRel, bytes);
      } catch (err) {
        writeStderrLine(`Failed to capture diff: ${(err as Error).message}`);
        return false;
      }
      diffText = bytes.toString('utf8');
      diffPath = diffRel;
      diffPathAbsolute = resolve(diffRel);
      // Digest of what was WRITTEN, over the bytes themselves. A round may read
      // two ranges before publishing one, so hashing at capture time would name
      // bytes no reader ever sees; hashing a decode of them would name bytes
      // nobody wrote.
      // 日本語: 「書き込んだ」もののダイジェストを、バイトそのものに対して取る。ラウンドは 1 つを公開する前に 2 つの範囲を
      // 読むことがあるので、取得時にハッシュすると誰も見ないバイトを指してしまい、デコード結果をハッシュすると誰も書いていないバイトを指してしまう。
      diffSha256 = createHash('sha256').update(bytes).digest('hex');
      return true;
    };

    // The incremental anchor rules first: an effective anchor scopes the diff
    // to `since..head` and the merge base is not consulted for the CAPTURE
    // (the range needs no base, so a failed base fetch does not cost the
    // incremental path) — but it IS consulted for the ruling, as the clamp
    // that keeps an anchor from scoping WIDER than the PR's own diff. Every
    // refusal falls back to the full range with its reason in the report —
    // never silently.
    //
    // 日本語
    // 増分アンカーを先に判定する。有効なアンカーは差分を `since..head` に絞り、「取得」には merge base を参照しない
    // （その範囲にベースは不要なので、ベース fetch の失敗が増分経路を損なわない）。ただし判定には参照する。
    // アンカーが PR 自身の差分より「広く」範囲を取らないようにする切り詰めとしてである。どの拒否も
    // 理由をレポートに残して全範囲にフォールバックし、黙って行うことはない。
    let anchor: {
      incremental: IncrementalDecision;
      diffBase: string | null;
    } | null = null;
    // yargs collapses a REPEATED flag into an array, and the recovery flow
    // that appends a second `--since` to a command that already carries one
    // is exactly how that happens. Left unnormalized, the array stringifies
    // to `"shaA,shaB"`, the comma fails the hex allowlist, and a valid
    // in-history anchor is refused as `unknown-commit` with no git probe run
    // at all. The LAST value wins — a repeated flag means "use this one".
    //
    // 日本語
    // yargs は「繰り返された」フラグを配列にまとめる。すでに `--since` を持つコマンドに 2 つ目を追加する復旧フローが
    // まさにその原因である。正規化しないと配列は `"shaA,shaB"` に文字列化され、カンマが 16 進の許可リストに落ち、
    // 履歴内の有効なアンカーが git プローブを一度も走らせずに `unknown-commit` として拒否される。
    // 「最後の」値を採用する（繰り返しのフラグは「こちらを使え」の意味）。
    const rawSince = Array.isArray(args.since)
      ? (args.since as string[])[args.since.length - 1]
      : args.since;
    // yargs' boolean-negation turns `--no-since` into `false` even for an
    // option declared `type: 'string'`. Anything that is not a string falls
    // through to the no-anchor path rather than reaching the hex test and,
    // later, `since.slice(…)` — which crashed the command after the worktree
    // existed and before any report was written.
    // 日本語: yargs の真偽値否定機能は、`type: 'string'` と宣言したオプションでも `--no-since` を `false` にする。
    // 文字列以外はアンカーなしの経路に回し、16 進テストや後の `since.slice(…)` に届かせない
    // （以前はワークツリー作成後・レポート書き込み前にコマンドがクラッシュしていた）。
    const sinceArg = typeof rawSince === 'string' ? rawSince : undefined;
    // WHO certified it, gated before the history is consulted at all: "clean
    // up to this sha" is the recorded identity's verdict, and `fetch-pr`
    // validates an anchor against the HISTORY, never against who certified
    // it — so an anchor from another model is ancestrally perfect and still
    // scopes this round past code it never reviewed.
    //
    // Ruled here rather than in the skill because every prompt-text version
    // of this comparison has been wrong: `{{model}}` interpolates the BARE
    // `config.getModel()` while every identity the CLI writes is
    // provider-qualified, so the two sides were never the same kind of string
    // and two providers exposing one model name passed each other's gate.
    // With the check here there is no identity comparison left in prompt text
    // at all — the orchestrator copies two fields and reads a decision.
    //
    // 日本語
    // 「誰が」認証したかを、履歴を参照する前にゲートする。「この sha まで問題なし」は記録された識別子（モデル）の判定であり、
    // `fetch-pr` はアンカーを「履歴」に照らして検証するだけで、誰が認証したかには照らさない。したがって別のモデルの
    // アンカーは祖先関係としては完璧でも、このラウンドをそのモデルがレビューしていないコードを越えて絞り込んでしまう。
    //
    // スキル側ではなくここで判定するのは、この比較をプロンプト文で書いた版がすべて誤っていたからである。
    // `{{model}}` は「素の」`config.getModel()` を埋め込むが、CLI が書く識別子はすべてプロバイダー修飾付きなので、
    // 両者は同じ種類の文字列ですらなく、同じモデル名を公開する 2 つのプロバイダーは互いのゲートを通過してしまった。
    // ここで確認すればプロンプト文に識別子の比較は一切残らず、オーケストレーターは 2 つのフィールドをコピーして判定結果を読むだけになる。
    const rawSinceModel = Array.isArray(args.sinceModel)
      ? args.sinceModel[args.sinceModel.length - 1]
      : args.sinceModel;
    const sinceModel =
      typeof rawSinceModel === 'string' ? rawSinceModel : undefined;
    const crossModel =
      sinceArg !== undefined &&
      sinceArg !== '' &&
      !certifierMatchesRound(sinceModel, roundModelIdFrom(process.env));
    if (crossModel) {
      anchor = {
        incremental: {
          since: sinceArg,
          effective: false,
          reason: 'cross-model-anchor',
        },
        diffBase: null,
      };
      writeStderrLine(
        `Incremental anchor not used — it was certified by ` +
          `${sinceModel ? `"${sinceModel}"` : 'no recorded identity'}, and ` +
          `this review runs as ` +
          `${roundModelIdFrom(process.env) || 'an unpublished identity'}. ` +
          `Reviewing the full range.`,
      );
    } else if (sinceArg !== undefined && sinceArg !== '') {
      try {
        anchor = resolveIncrementalAnchor(
          sinceArg,
          fetchedSha,
          {
            // A predicate answers "no" with exit 1. Any other failure is the
            // git surface being unavailable — reported as such rather than as
            // a verdict about the anchor, because the two lead to opposite
            // recovery flows (retry the transient one, never the deterministic).
            // No `^{commit}` peel here: with it, real git answers a
            // well-formed but unknown sha with 128, so the definitive-absent
            // branch was unreachable and every unknown anchor was reported as
            // a transient failure the recovery flow retries forever. The
            // hex allowlist already keeps the value flag-safe, and commit-ness
            // is `resolveCommit`'s job, which now runs before ancestry.
            //
            // 日本語
            // 述語（predicate）は「いいえ」を終了コード 1 で答える。それ以外の失敗は git が使えない状態であり、
            // アンカーについての判定ではなくそのように報告する。両者は逆の復旧フロー（一時的なものは再試行し、
            // 決定的なものは決して再試行しない）につながるからである。
            // ここでは `^{commit}` で剥がさない。剥がすと実際の git は形式は正しいが未知の sha に 128 を返すので、
            // 「確実に存在しない」分岐に到達できず、未知のアンカーはすべて一時的な失敗と報告され、復旧フローが
            // 永遠に再試行していた。16 進の許可リストがすでに値をフラグとして安全に保っており、コミットかどうかは
            // `resolveCommit` の役目で、今はそれが祖先判定より先に走る。
            commitExists: (sha) => {
              const { status } = gitExit('cat-file', '-e', sha);
              if (status === 0) return true;
              // 1 = "no such object"; 128 = "not a valid object name", which
              // is what git says for an abbreviation or an over-long hex that
              // names nothing (a SHA-256 marker read against SHA-1 history).
              // Both are the object's absence — deterministic, never retried.
              // Only a spawn failure or a signal is the surface failing.
              // 日本語: 1 = 「そのオブジェクトはない」、128 = 「有効なオブジェクト名ではない」。後者は何も指さない短縮形や
              // 長すぎる 16 進（SHA-1 の履歴に対して読んだ SHA-256 のマーカー）に git が返すもの。どちらもオブジェクトの
              // 不在で、決定的であり再試行しない。git 側の失敗はプロセス起動失敗とシグナルだけである。
              if (status === 1 || status === 128) return false;
              throw new GitUnavailable();
            },
            isAncestor: (a, b) => {
              const { status } = gitExit('merge-base', '--is-ancestor', a, b);
              if (status === 0) return true;
              if (status === 1) return false;
              throw new GitUnavailable();
            },
            // Same three-way split as its siblings: this is the only probe
            // that used to fold a transient git failure into a verdict about
            // the anchor, because `gitOpt` returns null for every non-zero
            // exit. 128 means "not a commit" (a blob, a tree, a name this
            // history cannot resolve); anything else is the surface.
            // 日本語: 兄弟と同じ 3 分岐。以前は一時的な git の失敗をアンカーの判定に畳み込んでいた唯一のプローブだった
            // （`gitOpt` は 0 以外のすべての終了で null を返すため）。128 は「コミットではない」（blob、tree、
            // この履歴で解決できない名前）を意味し、それ以外は git 側の問題である。
            resolveCommit: (sha) => {
              const { out, status } = gitExit('rev-parse', `${sha}^{commit}`);
              if (status === 0) return out;
              if (status === 128) return null;
              throw new GitUnavailable();
            },
          },
          { sha: mergeBaseSha, fetchFailed: baseFetchFailed },
          // The AGit-Flow rule (design D7): an Aone update AMENDS the single
          // CR commit in place and orphans the cached head, so the head test
          // refuses every update's anchor (the clamp fires only when the
          // update also rebased) — rule it without ancestry; the two heads'
          // diff is the update's delta. A force-pushed GitHub history keeps
          // the tests: there they are the detection.
          // 日本語: AGit-Flow のルール（設計 D7）。Aone の更新は 1 つの CR コミットをその場で「amend」してキャッシュした
          // head を孤立させるので、head テストはすべての更新のアンカーを拒否する（切り詰めは更新がリベースも伴うときだけ発火）。
          // 祖先関係なしで判定し、2 つの head の差分を更新の差分とする。force-push された GitHub の履歴ではテストを残す
          // （そちらではテストこそが検出手段である）。
          { noAncestry: platform.kind === 'aone' },
        );
      } catch (err) {
        if (!(err instanceof GitUnavailable)) throw err;
        // The git surface, not the anchor: an error exit or a kill says
        // nothing about whether the anchor is valid, and calling it
        // `not-an-ancestor` would tell the recovery flow never to retry.
        // 日本語: アンカーではなく git 側の問題。エラー終了や kill はアンカーの妥当性について何も語らず、
        // `not-an-ancestor` と呼ぶと復旧フローに「決して再試行するな」と伝えてしまう。
        anchor = {
          incremental: {
            since: sinceArg,
            effective: false,
            reason: 'capture-failed',
          },
          diffBase: null,
        };
      }
    } else if (sinceArg === '') {
      // yargs parses a bare `--since` (and `--since ""`) to the empty string.
      // Reporting it as `unknown-commit` would assert this history never held
      // a sha nobody supplied.
      // 日本語: yargs は値なしの `--since`（および `--since ""`）を空文字列に解析する。`unknown-commit` と報告すると、
      // 誰も指定していない sha をこの履歴が持ったことがないと断言することになる。
      writeStderrLine(
        'Ignoring --since with no value; reviewing the full diff.',
      );
    }
    /** Refuse the anchor, keeping every demotion one shape. （アンカーを拒否する。すべての格下げを同じ形に保つ） */
    // 【補足】`NonNullable<IncrementalDecision['reason']>` はインデックスアクセス型で reason の型を取り出し、
    // undefined を除いたもの（= 理由のリテラル型ユニオン）。
    const demote = (
      reason: NonNullable<IncrementalDecision['reason']>,
    ): void => {
      if (!anchor) return;
      anchor.incremental = {
        since: anchor.incremental.since,
        effective: false,
        reason,
      };
    };
    // The FULL range is read once, up front, whenever a base exists — even on
    // an incremental round. It is not a redundant capture: it is the fallback
    // every refusal lands on, the quantity `emptyDiff`/`collapsedFromUpstream`
    // are defined against (both compare the PR's whole diff, never a delta),
    // and the containment oracle the clamp cannot be. Reading it costs one
    // `git diff`; the savings incremental review exists for are agent time.
    //
    // 日本語
    // ベースが存在する限り、増分ラウンドでも「全」範囲を最初に一度読む。冗長な取得ではない。それはすべての拒否が
    // 着地するフォールバックであり、`emptyDiff`/`collapsedFromUpstream` が定義される基準量（どちらも差分ではなく
    // PR 全体の差分と比較する）であり、切り詰めでは担えない包含判定の基準（oracle）でもある。読むコストは
    // `git diff` 1 回で、増分レビューが節約したいのはエージェントの時間である。
    const fullBytes = mergeBaseSha === null ? null : readRange(mergeBaseSha);
    const fullText = fullBytes === null ? null : fullBytes.toString('utf8');
    if (mergeBaseSha === null) {
      writeStderrLine(
        `Could not resolve merge-base of ${meta.baseRefName} and ${ref}; ` +
          `agents will have to fall back to running \`git diff\` themselves.`,
      );
    }
    // The round's posture, read at capture time (#10104). Only a round that
    // is about to scope to an anchor asks: the fix-audit shape exists for
    // the critical-only re-review of the commits since the last round, and
    // without a usable anchor there is no "since". The floor is the CLI's
    // own recorded invocation (never the orchestrator's account of it), and
    // the side file is the same one compose's recovery reads next to this
    // plan, so the prediction and the resolution share their facts.
    //
    // 日本語
    // 取得時に読むラウンドの姿勢（posture、#10104）。アンカーで範囲を絞ろうとしているラウンドだけが問う。
    // 修正監査の形は前回ラウンド以降のコミットを Critical のみで再レビューするためのもので、使えるアンカーが
    // なければ「以降」がないからである。下限は CLI 自身が記録した呼び出し（オーケストレーターの申告ではない）で、
    // 補助ファイルは compose の復旧処理がこのプランの隣で読むものと同じなので、予測と決定が同じ事実を共有する。
    let postureCause: CriticalPostureCause | null = null;
    if (anchor?.diffBase) {
      let sideLedger: unknown = null;
      try {
        sideLedger = JSON.parse(
          readFileSync(
            join(dirname(out), `qwen-review-pr-${prNumber}-prev-ledger.json`),
            'utf8',
          ),
        );
      } catch {
        sideLedger = null;
      }
      postureCause = resolveCriticalPosture({
        recordedFloor: recordedSeverityFloor({
          callerPr: Number(prNumber),
          callerRepo: ownerRepo,
          // The host axis, bound to the evidence THIS command has (#10136):
          // the explicit flag, else the host of the remote under review
          // (the cwd origin submit's own chain reads — the one already
          // selected this fetch's platform above), else the gh fallback
          // (GH_HOST, else github.com). `resolveGhHost` alone never yields
          // a recorded Aone or GHE host, so a flagless capture of a
          // URL-shaped record missed the operator's explicit `suggestion`
          // — the one miss that spends the narrowed shape against an
          // instruction to keep the full one.
          //
          // Submit's chain has a fourth term this one deliberately omits
          // (#10136 round 23): the RECORDED binding. There it is the host
          // the write routes at, read from state the record does not
          // supply; here the record IS what is being read, so binding the
          // axis to the record's own host would make `recordedSeverityFloor`
          // compare a value against itself and the axis would stop ruling
          // at all. The two-names shape that term exists for — an Aone web
          // host beside its git host — is absorbed downstream instead, by
          // `hostsEquivalent`, and a bare-number record compares no host.
          //
          // 日本語
          // ホストの軸は「この」コマンドが持つ証拠に結びつける（#10136）: 明示的なフラグ、なければレビュー対象リモートの
          // ホスト（submit 自身の連鎖が読む cwd の origin で、上でこの fetch のプラットフォーム選択に使ったもの）、
          // なければ gh のフォールバック（GH_HOST、なければ github.com）。`resolveGhHost` 単独では記録された Aone や
          // GHE のホストを返さないので、フラグなしの取得では URL 形式の記録にある操作者の明示的な `suggestion` を
          // 見逃していた。それは全体の形を保てという指示に反して絞り込んだ形を使ってしまう唯一の見逃しである。
          //
          // submit の連鎖には、こちらが意図的に省く 4 つ目の項がある（#10136 ラウンド 23）: 「記録された」結びつき。
          // あちらでは書き込みが向かうホストで、記録が提供しない状態から読む。こちらでは記録こそが読む対象なので、
          // 軸を記録自身のホストに結びつけると `recordedSeverityFloor` が値をそれ自身と比較し、軸が判定しなくなる。
          // その項が存在する理由である 2 つの名前の形（git ホストと並ぶ Aone の web ホスト）は、代わりに下流の
          // `hostsEquivalent` が吸収し、番号だけの記録はホストを比較しない。
          callerHost:
            (typeof args.host === 'string' && args.host.trim()) ||
            (remoteUrl ? parseRemoteUrl(remoteUrl)?.host : undefined) ||
            resolveGhHost(undefined),
          defaultSeverityFloor: operatorReviewSettings().severityFloor,
          // No `skillArgs` seam here, deliberately: the caller-supplied
          // record path is honoured only with no session id present, and
          // this command refuses to run without one (the lease needs it) —
          // the seam would be dead code wearing a flag.
          // 日本語: ここには意図的に `skillArgs` の差し込み口を設けない。呼び出し側が指定する記録パスはセッション ID がない
          // ときだけ尊重されるが、このコマンドは ID なしでは実行を拒否する（リースに必要）ので、差し込み口はフラグを
          // まとったデッドコードになってしまう。
        })?.floor,
        sideLedger,
      });
    }
    /** True when the FINAL published diff is the incremental delta. （最終的に公開した差分が増分の差分であるとき true） */
    let scopedDelta = false;
    /** The PR's own hunks, narrowed to what changed since the anchor. （PR 自身のハンクを、アンカー以降に変わった部分に絞ったもの） */
    let narrowed: Buffer | null = null;
    /** What the narrowing selected, before the widening adds to it. （拡張で追加される前の、絞り込みが選んだもの） */
    let selection: NarrowSelection | null = null;
    /** The selection plus one import hop, and the record of why. （選択に import 1 ホップ分を加えたものと、その理由の記録） */
    let widened: WidenedScope | null = null;
    // 【補足】ここから増分スコープの組み立て。else-if の連鎖で「劣化（demote）理由」を順に判定し、
    // すべて通過したときだけ絞り込んだ差分を publish する。どこかで落ちれば全範囲（fullBytes）を公開する。
    if (anchor?.diffBase) {
      // An anchor that resolved to the merge base names the range already in
      // hand: re-running the identical `git diff` would spend the capture (and
      // its timeout) twice on the same bytes. Reachable without adversary —
      // commits older than the last round's head landing in the base.
      // 日本語: merge base に解決されたアンカーは、すでに手元にある範囲を指す。同じ `git diff` を再実行すると、同じバイトに
      // 取得（とそのタイムアウト）を 2 回費やす。悪意がなくても到達する（前回ラウンドの head より古いコミットがベースに入る場合）。
      const deltaBytes =
        anchor.diffBase === mergeBaseSha
          ? fullBytes
          : readRange(anchor.diffBase);
      const delta = deltaBytes === null ? null : deltaBytes.toString('utf8');
      if (deltaBytes === null || delta === null) {
        // Infrastructure, not anchor validity — but the report must not claim
        // an incremental scope the capture never produced.
        // 日本語: インフラの問題でアンカーの妥当性ではない。ただし取得が生まなかった増分スコープをレポートが主張してはならない。
        demote('capture-failed');
      } else if (delta.trim() === '') {
        // Commits since the anchor change no bytes: nothing new to review.
        // Same outcome as anchor-at-head, and the full range is published
        // below for the flows that continue anyway (a model change,
        // --comment).
        // 日本語: アンカー以降のコミットはバイトを変えていない（新たにレビューするものがない）。アンカーが head と同じ場合と
        // 同じ結果で、それでも続行するフロー（モデル変更、--comment）のために下で全範囲を公開する。
        anchor.incremental.upToDate = true;
      } else if (mergeBaseUnavailable) {
        // `git merge-base` could not answer: the probe's exit split throws on
        // every status except the deterministic exit-1 "no common ancestor"
        // — an exit-128 fatal, the 120s timeout kill, a spawn failure.
        // Something did fail, and the re-run re-runs exactly that probe, so
        // this is the retryable class — the same ruling the anchor probes'
        // GitUnavailable gets.
        // 日本語: `git merge-base` が答えられなかった。プローブの終了コード分岐は、決定的な終了コード 1「共通祖先なし」以外
        // （128 の致命的エラー、120 秒のタイムアウト kill、起動失敗）ですべて例外を投げる。何かが失敗しており、再実行は
        // まさにそのプローブを再実行するので、これは再試行可能な種類であり、アンカープローブの GitUnavailable と同じ判定になる。
        demote('capture-failed');
      } else if (mergeBaseSha === null && baseFetchFailed) {
        // No merge base because the FETCH failed and no local base ref
        // remained to resolve one from. (A merge-base walk that failed on the
        // surface is the arm above, not this one.) The class has TWO members
        // the exit
        // status cannot split — git exits 128 for BOTH: a transient fault (a
        // fresh CI clone whose base fetch hit a network blip), where the
        // re-run re-runs exactly the component that failed and can succeed,
        // and a deterministic refusal (the base branch deleted on the remote
        // — the refspec fetch fails identically every time), where it never
        // will. Something did fail, so this keeps the retryable reason;
        // SKILL.md's recovery paragraph bounds the retry to ONCE so the
        // deterministic member cannot re-fail every round until the cap.
        //
        // 日本語
        // fetch が失敗し、merge base を解決できるローカルのベース ref も残っていなかったため merge base がない
        // （git 側で失敗した merge-base の走査は上の分岐で、こちらではない）。この種類には終了コードで分けられない 2 つの
        // ケースがある（git はどちらも 128 で終わる）: 一時的な障害（ベース fetch がネットワークの瞬断に当たった新しい CI の
        // クローン。再実行は失敗した部品そのものを再実行し成功しうる）と、決定的な拒否（リモートでベースブランチが削除され、
        // refspec の fetch が毎回同じく失敗する。決して成功しない）。何かが失敗しているので再試行可能な理由を保つ。
        // SKILL.md の復旧の段落が再試行を「1 回」に制限するので、決定的なケースが上限まで毎ラウンド失敗し続けることはない。
        demote('capture-failed');
      } else if (mergeBaseSha === null) {
        // No merge base although the fetch SUCCEEDED: `git merge-base` found
        // no common ancestor — an unrelated-history PR. There is no PR diff to
        // narrow against, so no scope is built; but nothing THREW, and calling
        // it `capture-failed` asserts an infrastructure fault that did not
        // happen and puts the round in the class SKILL.md's recovery flow
        // retries. A re-run reproduces this exactly, so it names the
        // deterministic reason instead. Exit 1 is the only "no common
        // ancestor" signal the probe keeps — every other exit takes the
        // retryable arm above. One member folds in anyway: git ALSO exits 1
        // when it cannot read the object store on the walk, so a fault there
        // stamps this reason at any exit-status resolution, and the
        // determinism claimed here is unprovable for that member.
        //
        // 日本語
        // fetch は「成功した」のに merge base がない: `git merge-base` が共通祖先を見つけられなかった（無関係な履歴の PR）。
        // 絞り込みの基準となる PR 差分がないのでスコープは作らない。しかし何も例外を投げておらず、`capture-failed` と呼ぶと
        // 起きていないインフラ障害を主張し、SKILL.md の復旧フローが再試行する種類にラウンドを入れてしまう。再実行しても
        // まったく同じになるので、決定的な理由を付ける。プローブが残す「共通祖先なし」の信号は終了コード 1 だけで、
        // それ以外の終了は上の再試行可能な分岐に行く。1 つだけ畳み込まれてしまうケースがある: git は走査中にオブジェクト
        // ストアを読めないときにも 1 で終わるので、その障害はどの終了コード判定でもこの理由が付き、ここで主張する決定性は
        // そのケースについては証明できない。
        demote('nothing-to-narrow');
      } else if (fullBytes === null || fullText === null) {
        // A base WAS resolved and its capture threw — the 120s git timeout the
        // large long-lived PR `--since` exists for. That is infrastructure,
        // and a re-run can succeed, so this one keeps `capture-failed`.
        // 日本語: ベースは解決できたが、その取得が例外を投げた（`--since` が想定する大きく長寿命な PR での 120 秒の git タイムアウト）。
        // これはインフラの問題で再実行で成功しうるので、`capture-failed` を保つ。
        demote('capture-failed');
      } else if (
        (selection = selectNarrowing(fullBytes, deltaBytes)) === null
      ) {
        // The narrowing found nothing it could publish — all safe, because
        // keeping the full range costs a wider review and never a wrong one:
        // the "undo per feedback" round whose commits put lines back the way
        // the base had them, so the undone FILE no longer appears in
        // `base..head` at all (an undone file the PR's diff still carries
        // does not land here — the join fails closed and publishes its
        // section whole instead); a capture whose bytes do not survive
        // UTF-8; a delta the parser cannot read; and the fail-closed
        // refusal — the two captures key the same change differently (a path
        // or a rename), so narrowing would drop a change the PR's diff
        // displays.
        //
        // 日本語
        // 絞り込みが公開できるものを何も見つけなかった。全範囲を保つとレビューは広くなるが誤りにはならないので、すべて安全である:
        // 「指摘に従って元に戻した」ラウンドでコミットが行をベースと同じに戻し、戻したファイルが `base..head` にまったく
        // 現れなくなった場合（PR の差分がまだ持っている戻したファイルはここに来ない。結合はフェイルクローズしてそのセクション全体を
        // 公開する）、取得のバイトが UTF-8 として正しくない場合、パーサーが読めない差分の場合、そしてフェイルクローズの拒否
        // （2 つの取得が同じ変更を異なるキー（パスやリネーム）で表すため、絞り込むと PR の差分が表示する変更を落としてしまう）。
        // 【補足】`(selection = selectNarrowing(...)) === null` は条件式内での代入。代入結果を比較しつつ変数にも保存している。
        demote('nothing-to-narrow');
      } else if (
        // One import hop past what the round touched. The narrowing is sound
        // in one direction only: a caller cleared against the callee's OLD
        // shape is unchanged by definition, so no delta capture shows it, and
        // a scope holding only the touched files retires that seam at the
        // next re-anchor. The widening never narrows — with no edge to follow
        // it returns the narrowing's own paths — so the unwidened round is
        // the floor rather than a second path that could disagree with it.
        //
        // 日本語
        // ラウンドが変更したものから import を 1 ホップ先まで広げる。絞り込みは一方向にしか健全でない: 呼び出し先の「古い」形に
        // 対して問題なしとされた呼び出し元は定義上変更されていないので、どの差分取得にも現れず、変更ファイルだけのスコープでは
        // 次の再アンカー時にその境目（seam）が退役してしまう。拡張は決して狭めない（辿るエッジがなければ絞り込み自身のパスを返す）
        // ので、拡張前のラウンドが下限となり、それと食い違いうる別経路にはならない。
        // 【補足】カンマ演算子 `(a = ..., (b = ...) === null)` で、widened を計算してから narrowed を計算し、最後の式（narrowed が null か）が条件の値になる。
        ((widened = widenScope({
          anchor: anchor.diffBase ?? anchor.incremental.since,
          selection,
          readWorktree: containedWorktreeReader(wt),
        })),
        (narrowed = assembleSections(selection, widened.paths)) === null)
      ) {
        // `assembleSections` selects nothing only when the widened set names
        // no section the full capture carries, which the guards above already
        // rule out — but it is the same "nothing to publish" either way, and
        // the full range is the safe answer to it.
        // 日本語: `assembleSections` が何も選ばないのは、拡張後の集合が全体取得に含まれるセクションを 1 つも指さないときだけで、
        // 上のガードがそれをすでに排除している。それでもどちらも同じ「公開するものがない」であり、全範囲が安全な答えである。
        demote('nothing-to-narrow');
      } else {
        if (publish(narrowed)) {
          scopedDelta = true;
          anchor.incremental.scope = widened.scope;
          if (postureCause !== null) {
            anchor.incremental.posture = 'critical';
            anchor.incremental.postureCause = postureCause;
            writeStderrLine(
              `Critical posture (${postureCause}): fix-audit round shape — ` +
                `territory fan-out over the delta and its import-seam ` +
                `interaction files, with the reverse-audit waves narrowed ` +
                `to the delta territories plus the non-delta territories ` +
                `the previous waves could not certify dry.`,
            );
          }
          // The published hunks are byte-identical hunks of
          // `mergeBaseSha..head`, so that range is what downstream consumers
          // recomputing their own diffs must probe (Agent 7's test-efficacy
          // probe welds --base into its brief): it covers every published hunk
          // and never a byte the PR's diff does not display, while the anchor
          // range can carry hunks an undo round netted out of it.
          // 日本語: 公開したハンクは `mergeBaseSha..head` のハンクとバイト単位で同一なので、独自に差分を再計算する下流の消費者
          // （Agent 7 のテスト有効性プローブは --base を指示に埋め込む）が調べるべきはその範囲である。それは公開したすべての
          // ハンクを含み、PR の差分が表示しないバイトは含まない。一方アンカーからの範囲は、元に戻したラウンドが相殺したハンクを含みうる。
          anchor.incremental.diffBase = mergeBaseSha;
        } else {
          // The scope was built but could not be written: degrade like any
          // other capture failure rather than scoping to a file nobody has.
          // 日本語: スコープは作れたが書き込めなかった。誰も持っていないファイルに範囲を絞るのではなく、他の取得失敗と同様に劣化させる。
          demote('capture-failed');
        }
      }
    }
    if (!scopedDelta) {
      if (fullBytes !== null) publish(fullBytes);
      // `upToDate` is NOT demoted when the full range is unavailable. It is a
      // fact about the ANCHOR — nothing has landed since it — proven by the
      // delta capture (or, for anchor-at-head, by arithmetic), and neither
      // proof consults the base. The flow it primarily serves consumes no
      // plan at all: "No new changes since last review" stops the round. The
      // flows that DO continue past it read `diffPath` like every other
      // degraded round. Conditioning the anchor fact on the unrelated
      // full-range capture cost a PR whose base branch was deleted its stop
      // branch on every same-sha retry, whose only possible answer was
      // "up to date".
      //
      // 日本語
      // `upToDate` は全範囲が使えなくても格下げ「しない」。それは「アンカー」についての事実（それ以降何も入っていない）で、
      // 差分の取得（アンカーが head の場合は算術）で証明され、どちらの証明もベースを参照しない。主に役立つフローは
      // プランを一切使わない（「前回のレビュー以降に新しい変更なし」でラウンドを止める）。それを越えて続くフローは
      // 他の劣化ラウンドと同様に `diffPath` を読む。アンカーの事実を無関係な全範囲の取得に依存させると、ベースブランチが
      // 削除された PR は、答えが「最新」しかありえない同じ sha での再試行のたびに停止分岐を失っていた。
    }
    // `buildDiffPlan` throws when the chunks do not tile the diff — a coverage
    // hole. That must be loud, but it must not take the whole review with it: the
    // throw would fire after the worktree exists and before any report is
    // written. Degrade to the documented `diffPath: null` path instead, which
    // tells the skill to fall back and warn the user that coverage is partial.
    //
    // 日本語
    // `buildDiffPlan` はチャンクが差分を隙間なく覆わない（カバー漏れがある）と例外を投げる。それは目立たせるべきだが、
    // レビュー全体を道連れにしてはならない（例外はワークツリー作成後・レポート書き込み前に起きる）。代わりに
    // ドキュメント化された `diffPath: null` 経路に劣化させ、スキルにフォールバックと「カバー範囲が部分的」という警告を促す。
    let plan;
    /** The rescue tiled but its write failed — a capture fault, not a tiling one. （救済の分割は成功したが書き込みに失敗した。分割ではなく取得の失敗） */
    let rescueWriteFailed = false;
    /**
     * The partitioner refused. Tracked, not inferred from the refusal reason:
     * an anchor refused for its own cause (`not-an-ancestor`, say) whose
     * full-range diff then fails to tile keeps THAT reason, so reading the
     * reason to narrate the planless round told the operator "no diff could be
     * captured" moments after the capture succeeded and the partitioner warned.
     *
     * 日本語
     * 分割器が拒否した。拒否理由から推測せずフラグで追跡する。独自の原因（例えば `not-an-ancestor`）で拒否された
     * アンカーで、その後全範囲の差分が分割できなかった場合は「その」理由が残るので、理由を読んでプランなしのラウンドを
     * 説明すると、取得が成功し分割器が警告した直後に操作者へ「差分を取得できなかった」と伝えてしまっていた。
     */
    let partitionFailed = false;
    try {
      plan = buildDiffPlan(diffText, args.maxChunkLines);
    } catch (err) {
      partitionFailed = true;
      writeStderrLine(
        `WARNING: could not partition the diff (${(err as Error).message}). ` +
          `Falling back to a diff-less report; coverage will be partial.`,
      );
      diffPath = null;
      diffPathAbsolute = null;
      diffSha256 = null;
      plan = buildDiffPlan('', args.maxChunkLines);
      // A partition failure on a delta must not end the round diff-less while
      // the FULL range — already in hand — might tile fine: the delta is the
      // optimization, the full range is the review. Retry it, and demote under
      // the reason that names what actually happened (the capture succeeded;
      // the partitioner did not).
      // 日本語: 差分（delta）の分割失敗で、すでに手元にある「全」範囲なら分割できるかもしれないのに、ラウンドを差分なしで
      // 終えてはならない。差分は最適化で、全範囲こそがレビューである。全範囲で再試行し、実際に起きたこと
      // （取得は成功、分割器は失敗）を表す理由で格下げする。
      if (
        scopedDelta &&
        fullBytes !== null &&
        fullText !== null &&
        fullText.trim() !== ''
      ) {
        try {
          const rescued = buildDiffPlan(fullText, args.maxChunkLines);
          // A write failure here is degradation, not a tiling failure: the
          // inner catch must not swallow it into "both ranges refuse to tile"
          // and ship plan chunks beside a null `diffPath`.
          // `publish` is the sole writer of `diffText` as well as of the
          // path, so publishing BEFORE the swap is also what keeps the plan's
          // recorded selection identity (`buildPlanReport` below digests
          // `diffText`) over the text `rescued` was chunked from and the
          // bytes now on disk — not over the delta this branch abandoned.
          // 日本語: ここでの書き込み失敗は劣化であって分割失敗ではない。内側の catch がそれを「両方の範囲が分割を拒否」に
          // 飲み込み、null の `diffPath` の横にプランのチャンクを出荷してはならない。`publish` はパスだけでなく `diffText` の
          // 唯一の書き手でもあるので、差し替えの「前に」公開することで、プランに記録される選択の識別子（下の `buildPlanReport` が
          // `diffText` をダイジェストする）を、`rescued` の分割元テキストと今ディスクにあるバイトに対して保てる
          // （この分岐が放棄した差分に対してではなく）。
          if (publish(fullBytes)) {
            plan = rescued;
            scopedDelta = false;
            writeStderrLine(
              'Retried the partition over the full range, which tiled; the ' +
                'round is a full review.',
            );
          } else {
            // The rescue tiled but could not be written. Nothing was rescued:
            // the plan stays empty and `diffPath` stays null, so announcing a
            // full review — and, below, calling this a partition failure —
            // would both name the wrong thing. The write failure is the cause,
            // and it is the retryable one.
            // 日本語: 救済の分割はできたが書き込めなかった。何も救済されていない（プランは空のまま、`diffPath` は null のまま）ので、
            // フルレビューと告げることも、下でこれを分割失敗と呼ぶことも誤りになる。原因は書き込み失敗で、それは再試行可能なものである。
            rescueWriteFailed = true;
          }
        } catch {
          // Both ranges refuse to tile — keep the diff-less report.
          // 日本語: 両方の範囲が分割を拒否した。差分なしのレポートを保つ。
        }
      }
      // Whether or not the retry rescued the plan, the ruling cannot stand:
      // an `incremental: {effective: true}` over a full-range (or diff-less)
      // plan would send Agent 7 to a delta base while every other reader uses
      // the merge base — one round, two scopes.
      // NOT on an upToDate round: `upToDate` is a fact about the anchor, its
      // stop flow consumes no plan, and the rationale for demoting (Agent 7's
      // welded `--base` reading `diffBase`) cannot apply — an upToDate ruling
      // never carries one. Stripping it published "the anchor is invalid" for
      // an anchor that IS the head.
      //
      // 日本語
      // 再試行がプランを救済したかどうかにかかわらず、判定はそのままにできない。全範囲（または差分なし）のプランの上に
      // `incremental: {effective: true}` があると、他の読み手はすべて merge base を使うのに Agent 7 だけを差分のベースに
      // 向かわせてしまう（1 ラウンドに 2 つのスコープ）。
      // upToDate のラウンドでは行わない。`upToDate` はアンカーについての事実で、その停止フローはプランを使わず、格下げの根拠
      // （`diffBase` を読む Agent 7 の埋め込み `--base`）も当てはまらない（upToDate の判定はそれを持たない）。
      // それを剥がすと、head そのものであるアンカーについて「アンカーは無効」と公開していた。
      if (anchor?.incremental.effective && !anchor.incremental.upToDate) {
        demote(rescueWriteFailed ? 'capture-failed' : 'partition-failed');
      }
    }
    // Every refusal that ends with NO diff at all reports the planless reason,
    // whatever refused the anchor first. The contract downstream reads is "one
    // reason names the degraded flow" — three shapes (a partition failure, a
    // delta throw with the full-range capture also failing, a delta throw with
    // no merge base) used to publish `capture-failed` over a zero-chunk plan
    // while the skill's per-reason bullet said the full range was in hand. The
    // original refusal is not lost: the status line below names it.
    // No restamping. A reason names the CAUSE of the refusal — a capture that
    // threw, a partitioner that refused, an anchor ruled invalid — and whether
    // a PLAN exists is `diffPath`, which the report already carries. One field
    // meaning both facts is what renamed a deterministic partition failure
    // into the class SKILL retries, and put a validity refusal under a name
    // that invited re-running the invalid anchor.
    // The incremental status line is emitted AFTER planning, so it describes
    // the state the report actually publishes — a demotion above must not be
    // narrated as a scoped round.
    //
    // 日本語
    // 差分がまったくない状態で終わる拒否はすべて、最初に何がアンカーを拒否したかにかかわらず、プランなしの理由を報告する。
    // 下流が読む契約は「1 つの理由が劣化フローを示す」である。以前は 3 つの形（分割失敗、全範囲の取得も失敗した差分の例外、
    // merge base のない差分の例外）が、0 チャンクのプランの上に `capture-failed` を公開し、スキルの理由ごとの説明は
    // 全範囲が手元にあると言っていた。元の拒否は失われない（下のステータス行がそれを示す）。
    // 理由の付け直しはしない。理由は拒否の「原因」（例外を投げた取得、拒否した分割器、無効と判定されたアンカー）を表し、
    // プランが存在するかはレポートがすでに持つ `diffPath` で表す。1 つのフィールドに両方の事実を持たせたことが、
    // 決定的な分割失敗をスキルが再試行する種類に改名し、妥当性の拒否を無効なアンカーの再実行を誘う名前の下に置いてしまった。
    // 増分のステータス行はプラン作成の「後」に出力するので、レポートが実際に公開する状態を説明する
    // （上で格下げしたものを絞り込み済みラウンドとして語ってはならない）。
    if (anchor) {
      const inc = anchor.incremental;
      writeStderrLine(
        inc.upToDate
          ? `Incremental: anchor ${inc.since.slice(0, 10)} is up to date with the head — nothing new to review.`
          : inc.effective
            ? `Incremental: scoped to ${inc.since.slice(0, 10)}..${fetchedSha.slice(0, 10)}.`
            : `Incremental anchor ${inc.since.slice(0, 10)} refused (${inc.reason}); ${
                diffPath !== null
                  ? 'reviewing the full diff.'
                  : // `rescueWriteFailed` means the full range DID tile and only
                    // its write failed, so the partitioner is not what left the
                    // round planless — the write is.
                    // 日本語: `rescueWriteFailed` は全範囲の分割は成功し書き込みだけが失敗したことを意味するので、
                    // ラウンドをプランなしにしたのは分割器ではなく書き込みである。
                    partitionFailed && !rescueWriteFailed
                    ? 'the diff could not be partitioned — coverage will be partial.'
                    : 'no diff could be captured — coverage will be partial.'
              }`,
      );
    }

    let fullSrcDiffLines: number | undefined;
    if (fullText !== null) {
      if (!scopedDelta) {
        fullSrcDiffLines = plan.srcDiffLines;
      } else {
        try {
          fullSrcDiffLines = buildDiffPlan(
            fullText,
            args.maxChunkLines,
          ).srcDiffLines;
        } catch {
          // Advisory measurement only; compose-review stays silent without it.
          // 日本語: 参考値の計測にすぎない。これがなければ compose-review は何も言わないだけである。
        }
      }
    }

    // Aone does not advertise diff stats — fill them from the captured diff
    // so the report's diffStat and the stderr summary carry real numbers.
    // Runs AFTER the plan/rescue above, where `diffText` is FINAL: the
    // partition-rescue can republish the full range over a delta-scoped
    // capture, and a backfill run before it would advertise the delta's
    // numbers beside a diffPath pointing at the full merge-base diff. The
    // numbers must describe the SAME diff the report points at.
    //
    // 日本語
    // Aone は差分統計を公開しないので、取得した差分から埋め、レポートの diffStat と stderr の要約に実際の数値を載せる。
    // `diffText` が「確定」する上のプラン作成/救済の「後」に実行する。分割の救済は差分スコープの取得の上に全範囲を
    // 再公開しうるので、その前に埋めると、merge-base 全体の差分を指す diffPath の横に差分（delta）の数値を出してしまう。
    // 数値はレポートが指すのと「同じ」差分を表さなければならない。
    if (needsLocalStats) {
      const stats = computeDiffStats(diffText);
      meta.additions = stats.additions;
      meta.deletions = stats.deletions;
      meta.changedFiles = stats.changedFiles;
    }

    // 6. Emit the report. The window opening survives drift restarts: this
    // command overwrites its own report, and a reset boundary would hide any
    // bypass write made during the abandoned attempt from cleanup's audit.
    // 日本語: 6. レポートを出力する。監査期間の開始時刻は head ずれによる再起動をまたいで引き継ぐ。このコマンドは自身の
    // レポートを上書きするので、境界をリセットすると、放棄した試行中の（submit を経由しない）書き込みが cleanup の監査から隠れてしまう。
    const fetchedAt = new Date().toISOString();
    let auditSince = fetchedAt;
    let prevRaw: string | null = null;
    try {
      prevRaw = readFileSync(out, 'utf8');
    } catch (err) {
      // ENOENT is the normal first attempt for this target — silent. Any other
      // read failure (EACCES, EISDIR, I/O) is NOT "no previous report"; name it
      // so an operator is not sent toward the wrong cause.
      // 日本語: ENOENT はこの対象の通常の初回試行なので何も言わない。それ以外の読み込み失敗（EACCES、EISDIR、I/O）は
      // 「前回のレポートがない」ではないので、操作者を誤った原因に向かわせないよう明示する。
      // 【補足】`(err as NodeJS.ErrnoException).code` は Node.js のシステムエラーのコード（'ENOENT' など）を取り出す型アサーション。
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        writeStderrLine(
          `WARNING: could not read the previous fetch report at ${out} (${code ?? (err as Error).message}); ` +
            `the audit window starts at this fetch and may not reach an earlier abandoned attempt.`,
        );
      }
    }
    if (prevRaw !== null) {
      try {
        const prev = JSON.parse(prevRaw) as {
          prNumber?: unknown;
          fetchedAt?: unknown;
          auditSince?: unknown;
        };
        const prevSince =
          typeof prev.auditSince === 'string'
            ? prev.auditSince
            : typeof prev.fetchedAt === 'string'
              ? prev.fetchedAt
              : null;
        if (
          prev.prNumber === prNumber &&
          prevSince !== null &&
          !Number.isNaN(Date.parse(prevSince)) &&
          // `< auditSince` (which is `fetchedAt`, i.e. now) is also the upper
          // bound: the window opening only ever moves BACKWARD to an earlier
          // attempt, never forward. A corrupted far-future `auditSince`
          // (`"2099-…"`) is therefore rejected here — it would push the window
          // ahead of every real comment and silently report a clean audit.
          // Compared NUMERICALLY: `toISOString()` output happens to sort
          // chronologically, but a forged extended-year form
          // (`"+275760-…"`) parses to the far future while sorting
          // lexicographically BEFORE any `"2026-…"` string — a string
          // comparison inherits exactly the forgery this bound rejects.
          // 日本語: `< auditSince`（= `fetchedAt`、つまり現在）は上限でもある。期間の開始はより前の試行へ「戻る」方向にしか
          // 動かず、先へは進まない。そのため壊れた遠い未来の `auditSince`（`"2099-…"`）はここで拒否される（それは期間を
          // 実際のすべてのコメントより先に押しやり、黙って問題なしの監査を報告してしまう）。比較は「数値で」行う。
          // `toISOString()` の出力はたまたま時系列順に並ぶが、偽造された拡張年形式（`"+275760-…"`）は遠い未来として
          // 解析される一方、辞書順ではどの `"2026-…"` よりも「前」に並ぶので、文字列比較はこの上限が拒否する偽造をそのまま受け継いでしまう。
          Date.parse(prevSince) < Date.parse(auditSince)
        ) {
          auditSince = prevSince;
        }
      } catch {
        // The file exists but is unparseable — a crash mid-write leaves
        // truncated JSON. Silently resetting the window to this fetch would let
        // a bypass write from the abandoned attempt escape the audit, so warn:
        // the window may not reach it.
        // 日本語: ファイルは存在するが解析できない（書き込み途中のクラッシュは切り詰められた JSON を残す）。黙って期間を
        // この取得時点にリセットすると、放棄した試行からの迂回書き込みが監査を逃れてしまうので、期間が届かないかもしれないと警告する。
        writeStderrLine(
          `WARNING: the previous fetch report at ${out} is not valid JSON (a crash mid-write?); ` +
            `the audit window starts at this fetch and may not reach an earlier abandoned attempt.`,
        );
      }
    }
    // The content-verdict candidate: what a clean end of THIS round would let a
    // post-rebase round transfer. Computed here because this is the moment the
    // reviewed pairs are defined — plan files at `mergeBaseSha..fetchedSha` —
    // and written beside the plan unconditionally: promotion into the cache is
    // Step 8's clean-high-effort decision, not the capture's.
    // 日本語: 内容判定（content-verdict）の候補。「この」ラウンドが問題なしで終われば、リベース後のラウンドが引き継げるもの。
    // レビュー対象のペア（`mergeBaseSha..fetchedSha` のプランのファイル）が定まるのがこの時点なのでここで計算し、
    // プランの隣に無条件で書く。キャッシュへの昇格は取得処理ではなく Step 8 の「high effort で問題なし」の判断である。
    let cacheCandidatePath: string | undefined;
    if (diffPath !== null && mergeBaseSha && roundModelId === '') {
      // An anchor certified by nobody: the gate reads an empty identity as
      // a mismatch, so the candidate has nothing to certify. Withheld here —
      // unlike the local capture, which omits the key and lets `cache-commit`
      // promote the ledger alone — because a posting PR round's ledger
      // rides its marker, and for every PR round the absent field routes
      // Step 8 to the hand-written fallback, which persists the ledger and
      // omits `lastModelId`.
      // 日本語: 誰も認証していないアンカー（ゲートは空の識別子を不一致とみなすので、候補には認証すべきものがない）。
      // ローカル取得はキーを省いて `cache-commit` に台帳だけを昇格させるが、こちらはここで候補を保留する。投稿する PR ラウンドの
      // 台帳はマーカーに乗り、PR のラウンドではフィールドがないと Step 8 は手書きのフォールバック（台帳を保存し `lastModelId` を省く）に回るからである。
      writeStderrLine(
        'WARNING: the runtime published no model identity; the cache ' +
          'candidate is withheld (an anchor certified by nobody is refused ' +
          'at promotion), and Step 8 falls back to the template. The review ' +
          'itself is unaffected.',
      );
    } else if (diffPath !== null && mergeBaseSha) {
      // Pinned to the repo root: the pathspec-scoped ls-tree inside resolves
      // paths against git's cwd, and a fetch started from a subdirectory would
      // otherwise record every pair as (absent, absent) — a candidate that
      // later transfers clean verdicts over anything.
      // 日本語: リポジトリのルートに固定する。内部の pathspec 付き ls-tree はパスを git の cwd 基準で解決するので、
      // サブディレクトリから開始した fetch はすべてのペアを（なし, なし）と記録してしまう（後で何に対しても問題なしの判定を引き継ぐ候補になる）。
      const pairs = blobPairs(
        gitOpt('rev-parse', '--show-toplevel') ?? '.',
        mergeBaseSha,
        fetchedSha,
        plan.files.map((f) => f.path),
      );
      if (pairs !== null) {
        // Guarded for the reason the plan-partition step above is: this runs
        // after the worktree exists and before the report is written, and a
        // convenience artifact must never take the whole fetch with it.
        // 日本語: 上のプラン分割ステップと同じ理由でガードする。これはワークツリー作成後・レポート書き込み前に走り、
        // 便宜的な成果物が fetch 全体を道連れにしてはならない。
        try {
          cacheCandidatePath = tmpFile(
            `pr-${prNumber}`,
            'cache-candidate.json',
          );
          // `noFollow` guards the final element: a planted symlink at this
          // deterministic path would redirect the write onto its target. The
          // directory above it is the entry guard's — a redirected
          // `.qwen/tmp` refused the round before anything was written.
          // 日本語: `noFollow` は末端の要素を守る。この決まったパスに仕込まれたシンボリックリンクは書き込みをリンク先へ
          // 向けてしまう。その上のディレクトリは入口のガードの担当で、リダイレクトされた `.qwen/tmp` は何かを書く前にラウンドを拒否している。
          // 【補足】atomicWriteFileSync は一時ファイルに書いてから rename する原子的書き込み（途中でクラッシュしても半端なファイルが残らない）。
          atomicWriteFileSync(
            cacheCandidatePath,
            JSON.stringify(
              {
                v: 1,
                target: `pr-${prNumber}`,
                lastCommitSha: fetchedSha,
                mergeBaseSha,
                fileVerdicts: pairs,
                // WHO certified this anchor, recorded HERE rather than merged
                // in by Step 8 from `{{model}}`. That interpolates the BARE
                // model id, while every identity this CLI compares is
                // provider-qualified — two provider configurations exposing
                // one model name wrote the same token and passed each other's
                // same-model gate, which is the contract the anchor rests on.
                // Never empty here: the branch above withholds the whole
                // candidate when the runtime published nothing, because
                // `cache-commit` refuses an anchor certified by nobody.
                // 日本語: このアンカーを「誰が」認証したかを、Step 8 が `{{model}}` から後でマージするのではなく「ここ」で記録する。
                // あちらは「素の」モデル ID を埋め込むが、この CLI が比較する識別子はすべてプロバイダー修飾付きなので、同じモデル名を
                // 公開する 2 つのプロバイダー設定が同じトークンを書き、互いの同一モデルゲート（アンカーが依拠する契約）を通過してしまった。
                // ここでは決して空にならない。ランタイムが何も公開しなければ上の分岐が候補全体を保留する（`cache-commit` は誰も認証していない
                // アンカーを拒否するため）。
                lastModelId: roundModelId,
              },
              null,
              2,
            ),
            { noFollow: true },
          );
        } catch (err) {
          cacheCandidatePath = undefined;
          writeStderrLine(
            `WARNING: could not write the cache candidate ` +
              `(${(err as Error).message}); this round cannot anchor the next ` +
              `one's rebase survival, but the review itself is unaffected.`,
          );
        }
      } else {
        // Out loud, like the write failure above: a listing that failed —
        // an `ls-tree` error, or a filename the decode could not name
        // faithfully — otherwise reads exactly like a PR with no diff.
        // 日本語: 上の書き込み失敗と同様に声に出して伝える。一覧の失敗（`ls-tree` のエラー、またはデコードで正しく表せない
        // ファイル名）は、そうしないと差分のない PR とまったく同じに見えてしまう。
        writeStderrLine(
          'WARNING: could not list the blob pairs for the cache candidate; ' +
            "this round cannot anchor the next one's rebase survival, but " +
            'the review itself is unaffected.',
        );
      }
    }

    // Ruled once, up front: the report's `emptyDiff` flag below and the
    // prebuild gate after the write read the same answer (the rationale for
    // its two guards sits with the flag).
    // 日本語: 最初に一度だけ判定する。下のレポートの `emptyDiff` フラグと、書き込み後の prebuild のゲートが同じ答えを読む
    // （2 つのガードの根拠はフラグのところにある）。
    const emptyDiff = isEmptyDiff({
      diffPath: fullText === null ? null : diffRel,
      baseFetchFailed,
      diffText: fullText ?? '',
    });
    const wall = captureDeadline(process.env, args.deadline, plan);
    const result: FetchPrResult = {
      prNumber,
      ownerRepo,
      remote,
      ref,
      fetchedSha,
      fetchedAt,
      auditSince,
      // Record the TRIMMED host: setGhHost routes the padded-but-valid flag
      // fine, but downstream readers that re-validate (compose-review's plan
      // identity, the agent-prompt weld) must see the same canonical form, or
      // a padded host silently drops to github.com anchor links.
      // 日本語: 「トリム済み」のホストを記録する。setGhHost は空白付きでも有効なフラグを正しく振り分けるが、再検証する下流の読み手
      // （compose-review のプラン識別子、agent-prompt の埋め込み）は同じ正規形を見なければならず、そうでないと空白付きの
      // ホストは黙って github.com のアンカーリンクに落ちる。
      host: args.host?.trim() || null,
      worktreePath: wt,
      baseRefName: meta.baseRefName,
      headRefName: meta.headRefName,
      isCrossRepository: meta.isCrossRepository,
      ...(meta.authorAssociation !== undefined
        ? { authorAssociation: meta.authorAssociation }
        : {}),
      // Two gates, because the SKILL acts on this by recommending the PR be
      // closed as superseded — the one ruling here that is expensive to get
      // wrong. `diffPath` (set only on a SUCCESSFUL capture): a capture that
      // threw also leaves diffText empty, and closing off that would close a
      // live PR on an infrastructure error. `baseFetchFailed`: the merge base is
      // then "resolved from a possibly stale local ref" (the warning above says
      // so), and a stale base ref that already contains the head commits diffs
      // to empty — the same wrong recommendation, one cause further out.
      // Both flags are facts about the PR's WHOLE diff, never about a round's
      // scope, so both read `fullText` — the range this command now always
      // reads when a base exists. Keying them on the published diff made a
      // delta round judge the wrong quantity twice: the collapse ratio fired
      // against GitHub's full-PR stat on every incremental round, and an
      // emptied PR went unflagged because its own delta was not empty. Both
      // are full-range facts, so both read `fullText` on EVERY round, delta
      // -scoped or not.
      //
      // 日本語
      // ゲートが 2 つあるのは、スキルがこれに基づいて「置き換え済みとして PR をクローズする」ことを推奨するからで、ここで
      // 誤ると最も高くつく判定である。`diffPath`（取得に「成功」したときだけ設定）: 例外を投げた取得も diffText を空にするので、
      // それでクローズするとインフラのエラーで生きている PR を閉じてしまう。`baseFetchFailed`: その場合 merge base は
      // 「古い可能性のあるローカル ref から解決」されており（上の警告がそう言う）、すでに head のコミットを含む古いベース ref
      // との差分は空になる（原因が 1 つ遠いだけの同じ誤った推奨）。
      // どちらのフラグも PR の「全体」の差分についての事実であり、ラウンドのスコープについてではないので、どちらも `fullText`
      // （ベースがあればこのコマンドが今は常に読む範囲）を読む。公開した差分をキーにすると、差分ラウンドは誤った量を 2 回判定していた:
      // 縮小比率は増分ラウンドのたびに GitHub の PR 全体の統計に対して発火し、空になった PR は自身の差分が空でないため検出されなかった。
      // どちらも全範囲の事実なので、差分スコープかどうかにかかわらず「毎」ラウンド `fullText` を読む。
      // 【補足】`...(cond ? { k: v } : {})` は条件付きでプロパティを追加するスプレッド構文の定番の書き方（false 側は空オブジェクトで何も足さない）。
      ...(emptyDiff ? { emptyDiff: true } : {}),
      // Collapse detection compares recomputed reality against GitHub's
      // advertised stat: a 4x shrink past a 200-line floor is a rebase-lag
      // signature, not rounding. Both thresholds are deliberately coarse — this
      // is a disclosure, never a gate.
      //
      // The two sides are produced by different tools, so the ratio has floors
      // under it for a reason. Rename detection is the divergence that matters:
      // `--find-renames` is pinned here and GitHub applies its own, and a move
      // whose similarity lands on opposite sides of the two thresholds shrinks
      // one side and not the other. That is what the 4x buys — a threshold
      // disagreement moves the ratio by the size of one file, a genuine
      // upstream collapse moves it by the size of the PR. Kept as a disclosure
      // precisely because the ratio is not a measurement of the same quantity
      // twice.
      // Both comparisons above read the FULL merge-base range against GitHub's
      // advertised full-PR stat; a delta-scoped diff is a different quantity on
      // one side only. An incremental delta is always far smaller than the
      // advertised stat, so the collapse ratio would fire on every incremental
      // review — both flags are full-range facts, so both read `fullText` on
      // EVERY round, delta-scoped or not.
      // The collapse disclosure needs TWO independent quantities: the
      // platform-advertised full-PR stat and the recomputed full-range count.
      // Off GitHub the advertised half is locally derived FROM THE SAME
      // captured text — one source, not two — and on a delta-scoped round it
      // is delta-scoped beside a full-range count (a churned delta passing
      // containment would fire a false "overlapping merged PRs collapsed
      // this PR"). Skip it when the stats are locally derived; a genuine
      // upstream collapse cannot be disclosed without an independent fact.
      //
      // 日本語
      // 縮小（collapse）検出は、再計算した実態を GitHub が公開する統計と比較する。200 行の下限を超えたうえでの 4 倍の縮小は
      // 端数ではなくリベース遅れの兆候である。どちらの閾値も意図的に粗い（これは開示であってゲートではない）。
      //
      // 両側は別のツールが生成するので、比率の下に下限を置く理由がある。重要な食い違いはリネーム検出である。ここでは
      // `--find-renames` を固定し GitHub は独自のものを適用するので、類似度が 2 つの閾値の反対側に来る移動は一方だけを縮める。
      // 4 倍はそのためのもので、閾値の不一致はファイル 1 つ分しか比率を動かさないが、本物の上流での縮小は PR の大きさ分動かす。
      // 比率が同じ量を 2 回測ったものではないからこそ、開示にとどめている。
      // 上の比較はどちらも merge-base の「全」範囲を GitHub が公開する PR 全体の統計と比べる。差分スコープの差分は一方の側だけ
      // 別の量になる。増分の差分は常に公開統計よりはるかに小さいので、縮小比率は増分レビューのたびに発火してしまう。
      // どちらのフラグも全範囲の事実なので、差分スコープかどうかにかかわらず「毎」ラウンド `fullText` を読む。
      // 縮小の開示には「2 つの独立した」量が必要: プラットフォームが公開する PR 全体の統計と、再計算した全範囲の件数。
      // GitHub 以外では公開側の値は「同じ」取得テキストからローカルに導出したもの（情報源が 2 つではなく 1 つ）で、差分スコープの
      // ラウンドでは全範囲の件数の横に差分スコープの値が並ぶ（包含判定を通過した変更の多い差分が「重複してマージされた PR がこの PR を
      // 縮めた」と誤って発火する）。統計がローカル導出なら省略する。独立した事実なしに本物の上流での縮小は開示できない。
      ...(needsLocalStats
        ? {}
        : isCollapsedFromUpstream({
              diffText: fullText ?? '',
              baseFetchFailed,
              additions: meta.additions,
              deletions: meta.deletions,
            })
          ? { collapsedFromUpstream: true }
          : {}),
      diffStat: {
        files: meta.changedFiles,
        additions: meta.additions,
        deletions: meta.deletions,
      },
      mergeBaseSha,
      baseFetchFailed,
      diffPath,
      diffPathAbsolute,
      diffSha256,
      prDescriptionHasHan: /\p{Script=Han}/u.test(meta.body ?? ''),
      ...(fullSrcDiffLines === undefined ? {} : { fullSrcDiffLines }),
      ...(roundModelId ? { reviewModelId: roundModelId } : {}),
      ...(cacheCandidatePath ? { cacheCandidatePath } : {}),
      ...(anchor ? { incremental: anchor.incremental } : {}),
      ...buildPlanReport(
        plan,
        (path) => fileLineCount(fetchedSha, path),
        {
          operatorRoundCap: operatorReviewSettings().reverseAuditRounds,
          hasDeadline: wall.explicit,
          ...(anchor ? { incremental: anchor.incremental } : {}),
        },
        diffText,
      ),
      ...wall.fields,
      ...planEffortField(args.effort),
      ...(automaticReviewRequested() &&
      !args.resume &&
      !anchor?.incremental.effective &&
      !baseFetchFailed &&
      mergeBaseSha !== null &&
      fullText !== null &&
      isStaticDocsNavDiff(fullText, (side, path) =>
        gitRaw(
          'show',
          `${side === 'base' ? mergeBaseSha : fetchedSha}:${path}`,
        ).toString('utf8'),
      )
        ? { reviewProfile: DOCS_NAV_PROFILE }
        : {}),
    };

    // 【補足】ここでレポート JSON（--out）を書き出す。LLM 側のスキルや後続サブコマンドはこのファイルを読む。
    writeFileSync(out, stringifyPlanReport(result), 'utf8');

    // 6. Prebuild the worktree — install and compile it through Agent 7's
    //    own `build-test` — when this run asked for it (CI does; issue
    //    #10108). After the plan write, because `build-test` reads the plan
    //    for its file list; before the session ledger below, because the
    //    plan is rewritten with the outcome and the ledger keys on the plan's
    //    mtime — the run epoch every downstream fence reads through must be
    //    the FINAL write's. Not on an empty diff: the skill stops there
    //    before any agent runs, and an install nobody will use is pure cost.
    //    Best-effort by contract — the prebuild records a reason instead of
    //    throwing — and absent from the report entirely when not asked for,
    //    so every local review reads the plan it always did.
    //
    // 日本語
    // 6. この実行が要求したとき（CI は要求する。issue #10108）、Agent 7 自身の `build-test` を通してワークツリーを
    //    prebuild（インストールとコンパイル）する。`build-test` はファイル一覧をプランから読むのでプラン書き込みの後、
    //    プランは結果付きで書き直され、台帳はプランの mtime をキーにする（下流のすべてのフェンスが読む実行開始時刻は
    //    「最終」書き込みのものでなければならない）ので下のセッション台帳の前に行う。空差分では行わない（スキルはエージェント
    //    起動前にそこで止まり、誰も使わないインストールは純粋なコストである）。契約上ベストエフォートで（prebuild は例外を投げずに
    //    理由を記録する）、要求されなければレポートにまったく現れないので、すべてのローカルレビューは従来どおりのプランを読む。
    if (
      prebuildRequested() &&
      !emptyDiff &&
      result.reviewProfile !== DOCS_NAV_PROFILE
    ) {
      if (!prebuildCovered()) {
        // CI welds the opt-in together with a session-shell default that
        // carries the budget; a local opt-in has only the built-in 120s
        // default, and a prebuild started under it dies mid-install with
        // the whole fetch-pr call — the fail-open path never gets to
        // record anything. Warn and skip instead: the pre-prebuild flow is
        // exactly the status quo this module exists to improve on.
        // 日本語: CI はオプトインを、予算を賄うセッションシェルの既定値と一緒に設定する。ローカルのオプトインには組み込みの
        // 120 秒の既定値しかなく、その下で始めた prebuild はインストール途中で fetch-pr の呼び出しごと死に、フェイルオープンの経路は
        // 何も記録できない。代わりに警告して省略する。prebuild 以前のフローは、このモジュールが改善しようとしている現状そのものである。
        writeStderrLine(
          `Prebuild skipped: ${PREBUILD_ENV} is set, but the session shell ` +
            `default cannot carry the ${PREBUILD_BUDGET_S}s budget — the ` +
            `covering default is welded only by CI's review workflow. ` +
            `build-test installs and builds on its own path as before.`,
        );
      } else {
        // The call below is a blocking prefix of up to PREBUILD_BUDGET_S
        // that emits nothing until it returns (runBuildTest captures its
        // stdio), so a run killed mid-prebuild must leave a line naming
        // where it died.
        // 日本語: 下の呼び出しは最大 PREBUILD_BUDGET_S 秒ブロックし、戻るまで何も出力しない（runBuildTest が標準入出力を
        // 捕捉する）ので、prebuild 途中で kill された実行がどこで死んだかを示す 1 行を残しておく。
        writeStderrLine(
          `Prebuilding the worktree via build-test (${PREBUILD_ENV}=1, ` +
            `budget ${PREBUILD_BUDGET_S}s)...`,
        );
        result.dependencies = prebuildWorktree({
          plan: out,
          worktree: wt,
          report: tmpFile(`pr-${prNumber}`, 'prebuild.json'),
        });
        writeFileSync(out, stringifyPlanReport(result), 'utf8');
        const deps = result.dependencies;
        const took = `${Math.round(deps.durationMs / 1000)}s`;
        writeStderrLine(
          deps.installed && deps.built
            ? `Prebuilt the worktree in ${took}: dependencies installed and ` +
                `the scoped build closure compiled; build-test's install is ` +
                `a no-op on this tree.`
            : `Prebuild did not complete in ${took} (installed: ${deps.installed}, ` +
                `built: ${deps.built}${deps.note ? `; ${deps.note}` : ''}); ` +
                `build-test installs and builds on its own path as before.`,
        );
      }
    }
    // Record this session against the plan just written: a later `--resume`
    // reads the ledger to find this attempt's transcripts. After the plan
    // write, so the entry sits inside the run-epoch fence it is read through.
    // 日本語: 書いたばかりのプランに対してこのセッションを記録する。後の `--resume` は台帳を読んでこの試行のトランスクリプトを探す。
    // プラン書き込みの後に行うので、エントリはそれを読むときの実行開始時刻のフェンス内に収まる。
    appendRunSession(out);
    if (resumeRefusal === 'head-moved') {
      // The once-per-review restart bound, now a fact on disk. Recorded after
      // the plan write for the same fence reason as the session entry.
      // 日本語: 「レビューごとに 1 回まで」の再起動上限を、ディスク上の事実にする。セッションエントリと同じフェンスの理由でプラン書き込み後に記録する。
      recordRestart(
        out,
        `head-moved ${priorFetchedSha?.slice(0, 7) ?? 'unknown'}->${fetchedSha.slice(0, 7)}`,
      );
      // The cost is announced only once it is a fact (review R1-3 on
      // #15998): a fresh path that fails before this point charged nothing.
      // 日本語: コストは事実になってから告げる（#15998 のレビュー R1-3）。この時点より前に失敗した新規経路は何も消費していない。
      writeStderrLine(
        "This refusal spent the run's one head-movement restart.",
      );
    }
    writeStdoutLine(`Wrote fetch-pr report to ${out}`);
    if (diffPath) writeStdoutLine(`Wrote review diff to ${diffPath}`);
    // Surface diff stats to stderr so a human running the command interactively
    // sees something useful even without inspecting the JSON.
    // 日本語: 対話的にコマンドを実行する人が JSON を見なくても有用な情報を得られるよう、差分統計を stderr に出す。
    writeStderrLine(
      `PR #${prNumber} (${ownerRepo}): ${meta.changedFiles} files, +${meta.additions}/-${meta.deletions}, base=${meta.baseRefName}, head=${meta.headRefName}`,
    );
    warnOnReportSize(out, READ_FILE_CHAR_CAP);
    writeStderrLine(
      `Diff: ${plan.diffLines} lines (${plan.srcDiffLines} source, ` +
        `${plan.testDiffLines} test, ${plan.docsDiffLines} docs, ` +
        `${plan.generatedDiffLines} generated) ` +
        `/ ${plan.diffChars} chars -> ${plan.chunks.length} review chunk(s)`,
    );
    const heavy = result.files.filter((f) => f.heavy);
    if (heavy.length > 0) {
      writeStderrLine(
        `Heavily rewritten (whole-file invariant review): ${heavy
          .map((f) => `${f.path} (${f.changedLines}L, ${f.rewriteRatio})`)
          .join(', ')}`,
      );
    }
  } catch (err) {
    // Roll back only a lease THIS run created: a re-fetch enters holding
    // its own earlier lease, and deleting that would expose the session's
    // live worktree the moment a refused session retries. Compare before
    // deleting so a lease another session wrote during this run (the
    // manual-recovery path for a stuck one) survives too. Best-effort,
    // like the branch rollbacks: a failure here must not mask the
    // original cause.
    // 日本語: ロールバックするのは「この」実行が作ったリースだけ。再取得は自身の以前のリースを持ったまま入ってくるので、それを
    // 削除すると拒否されたセッションが再試行した瞬間にこのセッションの稼働中のワークツリーがさらされる。削除前に比較するので、
    // この実行中に別のセッションが書いたリース（詰まったものを手動で復旧する経路）も残る。ブランチのロールバックと同様に
    // ベストエフォートで、ここでの失敗が元の原因を覆い隠してはならない。
    if (holder === null) {
      tryRemove(() =>
        clearReviewWorktreeLeaseIfOwned(process.cwd(), leaseTarget, {
          sessionId,
          promptId,
        }),
      );
    }
    throw err;
  }
}

/**
 * Whether the capture found nothing to review.
 *
 * Extracted and pure because the SKILL ACTS on it — it recommends the PR be
 * closed as superseded — which makes it the one disclosure here that is
 * expensive to get wrong, and it was the one with no test. Both guards are
 * load-bearing and neither is about the diff: a capture that THREW also leaves
 * `diffText` empty (`diffPath` is set only on success), and a merge base
 * resolved from a stale local ref can already contain the head commits and so
 * diff to empty. Either would close a live PR on an infrastructure error.
 *
 * 日本語
 * 取得の結果、レビューするものが何もなかったかどうか。
 *
 * スキルがこれに基づいて「動く」（置き換え済みとして PR のクローズを推奨する）ので、ここで誤ると最も高くつく開示であり、
 * しかもテストのない唯一のものだったため、純粋関数として切り出した。2 つのガードはどちらも不可欠で、どちらも差分そのものの
 * 話ではない: 例外を投げた取得も `diffText` を空にする（`diffPath` は成功時だけ設定される）。また古いローカル ref から
 * 解決した merge base はすでに head のコミットを含み、差分が空になりうる。どちらもインフラのエラーで生きている PR を閉じてしまう。
 * 【補足】呼び出し元は runFetchPr()（レポートの emptyDiff と prebuild のゲート）。テストから直接呼べるよう export している。
 */
export function isEmptyDiff(i: {
  diffPath: string | null;
  baseFetchFailed: boolean;
  diffText: string;
}): boolean {
  return i.diffPath !== null && !i.baseFetchFailed && i.diffText.trim() === '';
}

/**
 * Whether the recomputed diff has collapsed against GitHub's advertised stat —
 * the rebase-lag signature.
 *
 * Both thresholds are coarse on purpose, and the reason is that the two sides
 * are produced by DIFFERENT tools: `--find-renames` is pinned locally while
 * GitHub applies its own, so a move whose similarity lands on opposite sides of
 * the two thresholds shrinks one side and not the other. The 4x is what buys
 * past that — a threshold disagreement moves the ratio by one file, a genuine
 * upstream collapse moves it by the size of the PR — and the 200-line floor
 * keeps small PRs, where one file IS the ratio, out of it entirely. A
 * disclosure, never a gate, precisely because it is not the same quantity
 * measured twice.
 *
 * 日本語
 * 再計算した差分が GitHub の公開統計に比べて縮んでいる（リベース遅れの兆候）かどうか。
 *
 * どちらの閾値も意図的に粗い。理由は両側が「別の」ツールで生成されるからである。ローカルでは `--find-renames` を固定し、
 * GitHub は独自のものを適用するので、類似度が 2 つの閾値の反対側に来る移動は一方だけを縮める。4 倍はそれを越えるためのもので、
 * 閾値の不一致はファイル 1 つ分しか比率を動かさないが、本物の上流での縮小は PR の大きさ分動かす。200 行の下限は、
 * ファイル 1 つがそのまま比率になる小さな PR を完全に除外する。同じ量を 2 回測ったものではないからこそ、ゲートではなく開示である。
 * 【補足】判定式: ベース取得成功 && 差分が空でない && 公開統計(追加+削除) >= 200 && 再計算の変更行数 × 4 <= 公開統計。
 */
export function isCollapsedFromUpstream(i: {
  diffText: string;
  baseFetchFailed: boolean;
  additions: number;
  deletions: number;
}): boolean {
  // The sibling guard, for the sibling reason — and it is the guard, not the
  // ratio, that was missing here. `isEmptyDiff` refuses to rule when the merge
  // base came from a possibly stale local ref because such a base can already
  // contain the head commits and diff to empty. The PARTIAL form of the same
  // cause lands here instead: a stale ref holding most of the head commits
  // shrinks the recomputed diff past the 4x ratio, and this flag then tells
  // Agent 0 a story — "overlapping merged PRs collapsed this one, read the
  // body as description-of-history" — that is wrong in the way that matters,
  // because the body's claims may be perfectly current and the real cause is
  // an infrastructure failure. A disclosure that steers how the body is read
  // has to be as sure of its base as a gate does.
  //
  // 日本語
  // 兄弟と同じガードを同じ理由で置く。ここに欠けていたのは比率ではなくガードの方だった。`isEmptyDiff` は merge base が
  // 古い可能性のあるローカル ref から来たときに判定を辞退する。そのようなベースはすでに head のコミットを含み、差分が空に
  // なりうるからである。同じ原因の「部分的な」形はここに来る: head のコミットの大半を持つ古い ref は再計算した差分を 4 倍の比率を
  // 越えて縮め、このフラグは Agent 0 に「重複してマージされた PR がこれを縮めたので、本文は履歴の説明として読め」という話を伝える。
  // 本文の主張は完全に最新かもしれず、本当の原因はインフラの失敗なので、それは肝心な点で誤っている。本文の読み方を左右する開示は、
  // ゲートと同じくらいそのベースに確信を持たなければならない。
  const advertised = i.additions + i.deletions;
  return (
    !i.baseFetchFailed &&
    i.diffText.trim() !== '' &&
    advertised >= 200 &&
    countDiffChangedLines(i.diffText) * 4 <= advertised
  );
}

/**
 * Changed (+/-) lines in a unified diff — headers excluded. Delegates to the
 * single hunk-state walker in computeDiffStats so the two can never disagree
 * (isCollapsedFromUpstream compares this against the advertised stats, and
 * for Aone the advertised stats COME from computeDiffStats — one walker, or
 * the ratio is load-bearing on two copies agreeing).
 *
 * POSITION, not prefix shape. Guessing by prefix (`^-(?!--)`) has to exclude
 * every line starting `--`, and a DELETED line whose own content starts `--`
 * arrives as `--- …`: markdown rules and YAML document markers, SQL and Lua
 * comments, a `--flag` in a script. Each one silently dropped a real changed
 * line, and every drop pushes the ratio toward a false `collapsedFromUpstream`
 * (the disclosure fires when the recomputed count comes in LOW).
 *
 * 日本語
 * unified diff の変更行（+/-）の数。ヘッダーは除く。computeDiffStats の唯一のハンク状態走査器に委譲するので、両者が
 * 食い違うことはない（isCollapsedFromUpstream はこれを公開統計と比較し、Aone では公開統計そのものが computeDiffStats から
 * 来る。走査器が 1 つでなければ、比率は 2 つのコピーが一致することに依存してしまう）。
 *
 * 判定は接頭辞の形ではなく「位置」で行う。接頭辞での推測（`^-(?!--)`）は `--` で始まるすべての行を除外せざるを得ないが、
 * 内容自体が `--` で始まる「削除」行は `--- …` として届く（Markdown の罫線や YAML のドキュメント区切り、SQL や Lua の
 * コメント、スクリプト中の `--flag`）。そのどれもが本物の変更行を黙って落とし、落とすたびに比率は誤った
 * `collapsedFromUpstream` に近づく（再計算した件数が「少ない」ときに開示が発火するため）。
 */
export function countDiffChangedLines(diffText: string): number {
  const { additions, deletions } = computeDiffStats(diffText);
  return additions + deletions;
}

/**
 * Additions / deletions / changed-files counted straight off a unified diff —
 * the single hunk-state walker (see countDiffChangedLines). Used when the
 * platform does not advertise diff stats (Aone); GitHub's `gh pr view`
 * reports them, so GitHub keeps the advertised numbers. Inside a hunk the
 * position is unambiguous — `---`/`+++` cannot be file headers there — so
 * track hunk state and count every `+`/`-` line in it; `diff --git` opens
 * the next file's header block and `\ No newline at end of file` is a marker,
 * not content.
 *
 * 日本語
 * unified diff から直接数えた追加行数・削除行数・変更ファイル数（唯一のハンク状態走査器。countDiffChangedLines を参照）。
 * プラットフォームが差分統計を公開しない場合（Aone）に使う。GitHub の `gh pr view` は報告するので GitHub では公開値を保つ。
 * ハンクの中では位置が曖昧でない（そこでは `---`/`+++` がファイルヘッダーになりえない）ので、ハンク状態を追跡してその中の
 * すべての `+`/`-` 行を数える。`diff --git` は次のファイルのヘッダーブロックを開き、`\ No newline at end of file` は
 * 内容ではなくマーカーである。
 * 【補足】処理: `diff --git` でファイル数+1・ハンク外へ、`@@` でハンク内へ、ハンク内の `+`/`-` を数える（`\` 行は除く）。
 */
export function computeDiffStats(diffText: string): {
  additions: number;
  deletions: number;
  changedFiles: number;
} {
  let additions = 0;
  let deletions = 0;
  let changedFiles = 0;
  let inHunk = false;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git')) {
      changedFiles++;
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk || line.startsWith('\\')) continue;
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return { additions, deletions, changedFiles };
}

// 【補足】yargs のコマンド定義（CommandModule）。command で位置引数、builder でオプション、handler で処理本体を指定する。
// packages/cli/src/commands/review.ts の `.command(fetchPrCommand)` で `qwen review fetch-pr` として登録される。
export const fetchPrCommand: CommandModule = {
  command: 'fetch-pr <pr_number> <owner_repo>',
  describe:
    'Prepare a PR review worktree: clean stale state, fetch the PR HEAD, create a worktree, and write a JSON state report',
  builder: (yargs) =>
    yargs
      .positional('pr_number', {
        type: 'string',
        demandOption: true,
        describe: 'PR number',
      })
      .positional('owner_repo', {
        type: 'string',
        demandOption: true,
        describe: 'GitHub "owner/repo"',
      })
      .option('remote', {
        type: 'string',
        default: 'origin',
        describe:
          'Git remote to fetch from (use "upstream" for fork-based workflows)',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Output JSON path (will be overwritten)',
      })
      .option('host', {
        type: 'string',
        describe:
          "The host the target lives on — it selects the platform, i.e. whether the fetch uses pull/<n>/head or refs/merge-requests/<id>/head. An Aone host (*.alibaba-inc.com) selects the Aone backend; omitted: detected from the remote under review, else the clone's origin, else GitHub.",
      })
      .option('max-chunk-lines', {
        type: 'number',
        default: DEFAULT_MAX_CHUNK_LINES,
        describe:
          'Target size, in diff lines, of each review chunk. A chunk boundary falls on a hunk boundary; a hunk larger than this is split only at a top-level declaration, never inside a function.',
      })
      .option('resume', {
        type: 'boolean',
        default: false,
        describe:
          'Continue an interrupted run of this PR when its on-disk state still matches (worktree at the fetched SHA, diff bytes unchanged, PR head unmoved, same model identity): keep the worktree, leave the plan untouched, and print {"resumed":true}. Falls through to a normal fresh fetch — printing {"resumed":false,"resumeRefused":"<reason>"} — whenever the state does not match.',
      })
      .option('effort', EFFORT_OPTION)
      .option('deadline', deadlineOption({ resumes: true }))
      .option('since', {
        type: 'string',
        describe:
          'Incremental anchor: the head sha the last clean review round ' +
          'covered (from the review cache, or the posted ledger marker). ' +
          'Validated against the fetched history here — an anchor that is ' +
          'unknown, or not an ancestor of the head, falls back to the full ' +
          'diff with the reason in the report. Ancestry is skipped on ' +
          'Aone, where an update AMENDS the single CR commit and orphans ' +
          "the cached head, so the two heads' diff is the update itself; " +
          'a valid anchor scopes the diff and the chunk plan to ' +
          "since..head. The decision is the report's `incremental` field.",
      })
      .option('since-model', {
        type: 'string',
        describe:
          'WHO certified the --since anchor: the `lastModelId` beside it in ' +
          'the review cache, or the `model` beside the marker sha. Copy it ' +
          'through verbatim — do NOT compare it to anything yourself. The ' +
          'anchor is used only when it matches the identity running this ' +
          'review; otherwise the report says `cross-model-anchor` and the ' +
          'round reviews the full diff, because "clean up to this sha" is ' +
          "the recorded identity's verdict and this command validates an " +
          'anchor against the history, never against who certified it.',
      }),
  // 【補足】--host を gh CLI 用に設定してから本体を実行する。`as unknown as FetchPrArgs` は
  // yargs の汎用型から独自の型への二段階キャスト（型安全性を一時的に外すので、Java のダウンキャストより緩い）。
  handler: async (argv) => {
    setGhHost((argv as { host?: string }).host);
    await runFetchPr(argv as unknown as FetchPrArgs);
  },
};
