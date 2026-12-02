/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review capture-local`: capture the working tree's diff — staged,
// unstaged, and untracked — and partition it into review chunks, in one pass.
// The local counterpart of `fetch-pr`.
//
// This used to be a `git diff` command line typed out in the skill prompt, with
// ten flags to pin and a redirect to dodge Shell model-output truncation. Two things
// were wrong with that. The flags drifted from the ones `fetch-pr` pins (they
// now live in `lib/diff-flags.ts`, shared). And the command it told the model to
// run — `git diff HEAD` — cannot see an untracked file, so every brand-new file
// in the working tree went unreviewed and a working tree whose only change was a
// new file reported "no changes to review".
//
// 日本語
// `qwen review capture-local`: 作業ツリーの diff — ステージ済み（staged）、未ステージ（unstaged）、
// 未追跡（untracked）— を取得し、1 回の処理でレビュー用チャンクに分割する。
// `fetch-pr`（PR の diff 取得）のローカル版にあたる。
//
// 以前はスキルのプロンプトに `git diff` のコマンドラインが書き下されており、固定すべきフラグが
// 10 個と、Shell のモデル出力切り詰めを避けるためのリダイレクトが付いていた。これには 2 つの
// 問題があった。フラグが `fetch-pr` が固定するものとずれていった（現在は共有の
// `lib/diff-flags.ts` にある）。そしてモデルに実行させていたコマンド — `git diff HEAD` — は
// 未追跡ファイルを見られないため、作業ツリーの新規ファイルはすべてレビューされず、
// 新規ファイルだけが変更だった作業ツリーは「レビューする変更なし」と報告された。
//
// 【補足】このファイルの役割:
// - `qwen review capture-local` サブコマンド（packages/cli/src/commands/review.ts で登録）の実装。
//   `/review`（引数なし＝ローカル変更、またはファイルパス指定）時にレビュースキルの Step 1 で呼ばれる。
// - 処理の大枠: (1) ./lib/local-diff.ts の captureLocalDiff() で diff を取得 → (2) ./lib/diff-plan.ts の
//   buildDiffPlan() でチャンクに分割 → (3) 次ラウンド用の「キャッシュ候補（cache candidate）」を
//   ファイル内容ハッシュから作成 → (4) `--cache` があれば前回ラウンドとの差分だけに絞る
//   インクリメンタル（incremental）スコープ化 → (5) 「レビュー対象なし」の確定停止（stop）判定 →
//   (6) プランレポート JSON と diff ファイルを書き出す。
// - コメントの大半は「レビューしていないバイト列を、レビュー済みとして認証（certify）してしまう」
//   事故を防ぐための安全側（fail closed）の設計理由の説明。迷ったら「フルレビューのやり直し」
//   （コストは 1 ラウンド分）を選び、「誤った認証」は絶対に選ばない、という方針で一貫している。
// - 関連: ./lib/local-anchor.ts（ハッシュ・キャッシュ）、./cache-commit.ts（Step 8 で候補を昇格）、
//   ./run.ts（`qwen review run` の親プロセス。stop.json やプランをポーリングする）。

import type { CommandModule } from 'yargs';
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core/utils/atomicFileWrite.js';
import {
  writeStdoutLine,
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import {
  assertWritableOutPath,
  commandPrefixed,
  ensureReviewTmpDir,
  repoRelativeOf,
  REVIEW_CACHE_DIR,
  tmpFile,
} from './lib/paths.js';
import { safeTarget } from '../../utils/paths.js';
import { planEffortField } from './lib/effort.js';
import {
  deadlineOption,
  EFFORT_OPTION,
  type ReviewEffort,
} from './parse-args.js';
import { captureLocalDiff, type SkippedFile } from './lib/local-diff.js';
import {
  buildDiffPlan,
  sliceDiffByLines,
  READ_FILE_CHAR_CAP,
} from './lib/diff-plan.js';
import {
  type IncrementalBlock,
  buildPlanReport,
  warnOnReportSize,
  stringifyPlanReport,
  type PlanReport,
} from './lib/report.js';
import { operatorReviewSettings } from './lib/review-settings.js';
import { captureDeadline, validateDeadlineFlag } from './lib/deadline.js';
import { gitOpt } from './lib/git.js';
import { inertText } from './lib/inert-text.js';
import { certifierMatchesRound, roundModelIdFrom } from './lib/round-model.js';
import {
  changedSince,
  invisibleTrackedPaths,
  movedSince,
  hashWorktreeFiles,
  isPathProvablyAbsent,
  type readLocalCache,
  readLocalCacheFromBytes,
  revisionIdentities,
  stateIdOf,
  UNHASHABLE,
  type LocalCacheCandidate,
} from './lib/local-anchor.js';
import {
  dependentsOfChanged,
  discoverWorkspacePackages,
} from './lib/import-graph.js';

// 【補足】yargs がパースした CLI 引数。`file?:` の `?` はオプショナル（undefined になりうる）を表す
// （Java では null 許容フィールドに相当）。
interface CaptureLocalArgs {
  out: string;
  file?: string;
  target: string;
  untracked: boolean;
  effort?: ReviewEffort;
  /** `--deadline`: minutes, or `none`; omitted for the tier's default wall. （`--deadline`: 分数、または `none`。省略時は effort 段階ごとの既定の制限時間） */
  deadline?: string;
  cache?: string;
}

// 【補足】`PlanReport & { ... }` は交差型（intersection type）。PlanReport の全フィールドに
// 以下のフィールドを足した型になる（Java でいえば継承で項目を追加したクラスに近い）。
type CaptureLocalResult = PlanReport & {
  /**
   * The review's target token, as the CLI derived it — the stem every other
   * artifact of this round must carry. Read it; do not recompute it. The
   * plan's own `--out` is the one name the caller may choose freely, because
   * the caller both writes and reads that one.
   *
   * 日本語
   * CLI が導出したレビューのターゲットトークン。このラウンドの他のすべての成果物（artifact）の
   * ファイル名の語幹になる。読み取って使うこと。再計算してはならない。プラン自身の `--out` だけは
   * 呼び出し側が自由に決めてよい名前である。呼び出し側がそれを書きも読みもするからだ。
   */
  target: string;
  /** The review's effort, recorded so the roster reads one value everywhere. （レビューの effort。ロースターがどこでも同じ値を読むよう記録する） */
  effort?: ReviewEffort;
  diffPath: string;
  diffPathAbsolute: string;
  /** Untracked files whose contents are in the diff — `git diff` shows none. （内容が diff に含まれている未追跡ファイル。`git diff` では 1 つも表示されない） */
  untrackedFiles: string[];
  /** Untracked files that were NOT reviewed. Named, never silently dropped. （レビューされなかった未追跡ファイル。黙って捨てずに名指しする） */
  skippedFiles: SkippedFile[];
  /** Present only when `--cache` scoped this capture incrementally. （`--cache` によってこの取得がインクリメンタルに絞り込まれたときだけ存在する） */
  incremental?: IncrementalBlock;
  /**
   * Where this round's cache candidate landed — Step 8 promotes it on a
   * clean run. A round that could not anchor still publishes one, carrying
   * the findings ledger alone (#12657). ABSENT when the write failed, or on
   * a plain local ledger-only round with no chunks — the 0-chunk WARNING
   * shapes end without a verdict, so there is no ledger to persist (a file
   * review keeps it: it reviews the whole file whatever the diff) — because
   * Step 8 branches on this field's presence.
   *
   * 日本語
   * このラウンドのキャッシュ候補が置かれた場所 — Step 8 はクリーンな実行のときにこれを昇格
   * （promote）する。アンカー（anchor）を張れなかったラウンドも、指摘台帳（findings ledger）だけを
   * 載せた候補を公開する（#12657）。書き込みが失敗した場合、またはチャンク 0 の素のローカル
   * 台帳のみラウンドでは「存在しない」— チャンク 0 の WARNING 形は判定なしで終わるので、永続化する
   * 台帳がない（ファイルレビューは除く: diff に関係なくファイル全体をレビューするので台帳を保持する）。
   * Step 8 はこのフィールドの有無で分岐するため、この区別が重要になる。
   */
  cacheCandidatePath?: string;
  /**
   * The written candidate's own `stateId`, for Step 8 to pass as
   * `cache-commit --state-id`. The candidate path is stable per target and
   * local/file reviews take no lease, so a concurrent same-target run
   * overwrites the file mid-round — indistinguishable by path, mtime or
   * shape — and the command refuses a candidate whose stateId is not this
   * one at the read it promotes from (a check the orchestrator made earlier
   * would not bind that read). The refusal is treated exactly like a
   * withheld candidate (R17-4, R24-2). Absent exactly when
   * `cacheCandidatePath` is.
   *
   * 日本語
   * 書き込んだ候補自身の `stateId`。Step 8 が `cache-commit --state-id` に渡すためのもの。
   * 候補のパスはターゲットごとに固定で、ローカル／ファイルレビューはリース（lease、排他の
   * 取得）を取らないため、同じターゲットの並行実行がラウンドの途中でファイルを上書きしうる —
   * パス・更新時刻（mtime）・形からは区別できない — そこでコマンドは、昇格元を読んだ時点で
   * stateId がこれと異なる候補を拒否する（オーケストレーターが事前に行う検査では、その読み取りを
   * 拘束できない）。拒否は、差し控えられた候補とまったく同じに扱われる（R17-4, R24-2）。
   * `cacheCandidatePath` が無いときに限り、これも無い。
   */
  cacheCandidateStateId?: string;
  /**
   * Where this target's review cache lives — resolved here, not predicted.
   *
   * Every ledger read and the Step 8 write name `<target>.json`, and
   * `target` does not exist until this command derives it from `--file`.
   *
   * 日本語
   * このターゲットのレビューキャッシュの場所 — 予測ではなく、ここで解決したもの。
   *
   * 台帳の読み取りも Step 8 の書き込みもすべて `<target>.json` を指すが、`target` は
   * このコマンドが `--file` から導出するまで存在しない。
   */
  cachePath: string;
};

/**
 * Render a repo path for a terminal.
 *
 * A filename is workspace-controlled data, and git permits almost any byte in
 * one — including newlines and ESC. Printed raw, a path can forge a second
 * warning line ("...was NOT reviewed\nIncluded 3 untracked files") or emit an
 * OSC/CSI sequence at the user's terminal. `JSON.stringify` escapes the control
 * characters and quotes the result; the machine-readable report keeps the real
 * bytes.
 *
 * 日本語
 * リポジトリ内のパスを端末表示用に整形する。
 *
 * ファイル名はワークスペース側が制御できるデータであり、git はほぼ任意のバイトを許す —
 * 改行や ESC も含む。生のまま出力すると、パスが 2 行目の警告（「...was NOT reviewed\nIncluded 3
 * untracked files」）を偽造したり、ユーザーの端末に OSC/CSI エスケープシーケンスを送り込んだり
 * できる。`JSON.stringify` は制御文字をエスケープして結果を引用符で囲む。機械可読なレポート側には
 * 本来のバイト列を残す。
 */
// …and it is `inertText`, not a copy of it. This function used to carry its
// own C0+DEL class, which is the narrow one `inertText` was extracted to stop
// people re-deriving — so U+2028 (a forged second line), the 8-bit C1
// introducers and the invisible Cf class all passed through here verbatim and
// UNQUOTED, out of the very sink the extraction's header names as protected.
// Wrapped, not aliased: `inertText(value, maxChars = 200)` takes a second
// argument, and this is used as `paths.map(display)` — which hands `map`'s
// INDEX to `maxChars` and clips the first element to zero characters. The
// arity is the whole reason for the wrapper.
//
// 日本語
// …そしてその実体は `inertText` であって、そのコピーではない。この関数は以前、独自の C0+DEL の
// 文字クラスを持っていたが、それはまさに `inertText` が「各自で再導出しないように」と切り出された
// 狭いクラスだった — そのため U+2028（偽の 2 行目を作る）、8 ビットの C1 導入文字、不可視の Cf
// クラスがすべて、ここを素通りし、しかも引用符なしで出力されていた。切り出し元のヘッダーが
// 「保護対象」と明記している出力先から、である。
// 別名（alias）ではなくラッパーにしている: `inertText(value, maxChars = 200)` は第 2 引数を取り、
// これは `paths.map(display)` として使われる — すると `map` のインデックスが `maxChars` に渡され、
// 先頭要素が 0 文字に切り詰められてしまう。引数の個数（arity）こそがラッパーの存在理由である。
// 【補足】JavaScript の Array.prototype.map はコールバックに (要素, インデックス, 配列) を渡すため、
// 省略可能な第 2 引数を持つ関数をそのまま渡すと意図せずインデックスを受け取ってしまう（Java の
// Stream.map にはない JS 特有の落とし穴）。
const display = (path: string): string => inertText(path);

/**
 * Cached paths that dropped out of THIS capture while still on disk — and
 * that the base HEAD does not certify.
 *
 * A path the cached round hashed that this one no longer sees is normally a
 * deletion, which the symmetric difference rightly treats as a change. But
 * "still on disk and out of the capture" is not a deletion — it is a capture
 * that stopped SEEING the path: an ignore rule added between rounds is the
 * live case (`ls-files --others --exclude-standard` stops enumerating it),
 * and the flag clause in `anchorRefusalReason` cannot see it because no flag
 * changed. Such a path reads as "vanished", the slice keeps zero sections,
 * and the scope-emptied stop fires over bytes no round captured — decided,
 * and repeated every round, because a stop never advances the cache.
 *
 * The discriminator is the base HEAD, asked of BYTES, not of names: a
 * TRACKED path left the diff because its bytes now equal the tree the diff
 * is taken against, and only that equality certifies it — the designed
 * discarded-change shape the scope-emptied stop decides. Naming the path in
 * HEAD's tree is not the same fact: under
 * `git update-index --assume-unchanged` (and `--skip-worktree`) git hides
 * the edited tracked file from `git diff HEAD` while `ls-tree HEAD` still
 * names it, so a name check certified a divergence no round ever read. A
 * path whose worktree bytes do not byte-compare equal to its HEAD identity
 * — or that either side cannot hash — is refused, at the cost of a full
 * round.
 *
 * 日本語
 * キャッシュ済みのパスのうち、ディスク上にまだあるのに「今回の取得」から外れたもの — かつ、
 * ベースの HEAD がそれを認証しないもの。
 *
 * キャッシュされたラウンドがハッシュしたのに今回は見えないパスは、通常は削除であり、
 * 対称差（symmetric difference）はそれを正しく変更として扱う。しかし「ディスク上にあるのに取得から
 * 外れた」は削除ではない — 取得がそのパスを「見なく」なったのである。ラウンド間に追加された
 * ignore ルールが現実の例で（`ls-files --others --exclude-standard` がそのパスを列挙しなくなる）、
 * `anchorRefusalReason` のフラグ条件はフラグが何も変わっていないのでこれを検知できない。
 * そうしたパスは「消えた」と読まれ、スライスはセクションを 1 つも残さず、どのラウンドも取得して
 * いないバイト列に対して「スコープが空になった（scope-emptied）」停止が発火する — しかも確定
 * （decided）扱いで、停止はキャッシュを進めないので毎ラウンド繰り返される。
 *
 * 判別の基準はベースの HEAD であり、名前ではなく「バイト列」に問う: 追跡（TRACKED）パスが diff から
 * 外れたのは、そのバイト列が diff の比較対象ツリーと等しくなったからであり、その等価性だけが
 * 認証の根拠になる — これがスコープ空停止が判定する、設計上の「変更を破棄した」形である。
 * HEAD のツリーにそのパス名があることは同じ事実ではない:
 * `git update-index --assume-unchanged`（および `--skip-worktree`）の下では、git は編集済みの
 * 追跡ファイルを `git diff HEAD` から隠すのに `ls-tree HEAD` はまだ名前を返すので、名前による
 * 検査では、どのラウンドも読んでいない乖離を認証してしまっていた。作業ツリーのバイト列が HEAD の
 * 識別子とバイト比較で一致しないパス — あるいはどちらかの側でハッシュできないパス — は、
 * フルラウンドのコストを払ってでも拒否する。
 *
 * 【注意: 実装との差異】この JSDoc は vanishedStillOnDisk() の説明だが、間に isDirectorySubject() の
 * JSDoc と本体が挟まっているため、エディタ上では直後の関数の説明に見えない（内容自体は
 * vanishedStillOnDisk の実装と一致している）。
 */
/**
 * Whether a FILE review's subject is a directory — the one shape that must
 * not enter the anchor's hashed population (see the call site). Only a
 * confirmed directory answers true: an unmeasurable path keeps the
 * pre-existing behaviour rather than silently dropping the subject's
 * coverage, the opposite lean from the ENOENT-only rules elsewhere because
 * the risk here is a poisoned anchor, not a false certification.
 *
 * 日本語
 * ファイルレビューの対象がディレクトリかどうか — アンカーのハッシュ対象集合に入れてはならない
 * 唯一の形（呼び出し箇所を参照）。true を返すのはディレクトリだと確認できた場合だけ:
 * 測定できないパスは、対象のカバレッジを黙って落とすのではなく従来の振る舞いを保つ。
 * 他所の「ENOENT のときだけ」ルールとは逆向きの傾け方だが、それはここでのリスクが
 * 誤った認証ではなく、汚染されたアンカーだからである。
 * 【補足】lstatSync はシンボリックリンクを辿らずにリンク自体の情報を返す（stat との違い）。
 */
function isDirectorySubject(repoRoot: string, rel: string): boolean {
  try {
    return lstatSync(join(repoRoot, rel)).isDirectory();
  } catch {
    return false;
  }
}

function vanishedStillOnDisk(
  repoRoot: string,
  headSha: string | null,
  cachedFiles: Record<string, string>,
  currentHashes: Record<string, string>,
): string[] {
  const onDisk: string[] = [];
  // One memo for this one enumeration (R2-1): a subtree dropped between
  // rounds sends every vanished path down the same missing ancestor chain,
  // and sharing the probe results keeps the walk to one probe per ancestor
  // instead of one per path times depth — the same discipline
  // `invisibleTrackedPaths` applies (R1-6; see the walk in
  // isPathProvablyAbsent).
  //
  // 日本語
  // この 1 回の列挙につき 1 つのメモ（R2-1）: ラウンド間でサブツリーが落ちると、消えたパスが
  // すべて同じ「存在しない祖先ディレクトリの連鎖」を辿ることになる。プローブ結果を共有すれば、
  // 走査は「パス数 × 深さ」回ではなく祖先 1 つにつき 1 回のプローブで済む —
  // `invisibleTrackedPaths` が採っている規律と同じ（R1-6。isPathProvablyAbsent の走査を参照）。
  // 【補足】処理の流れ: (1) キャッシュにあって今回のハッシュに無いパスを集める →
  // (2) ENOENT で「確実に存在しない」と証明できたもの（本当の削除）は除外 → (3) 残りについて
  // 作業ツリーと HEAD の識別子を比較し、一致しないものだけを返す。
  const ancestorProbes = new Map<string, boolean>();
  for (const p of Object.keys(cachedFiles)) {
    if (Object.hasOwn(currentHashes, p)) continue;
    // Only ENOENT-proven absence may skip the re-check (R19-3): every
    // unmeasurable shape the helper refuses stays on the on-disk list.
    // 日本語: ENOENT（ファイルが存在しない）で証明された不在だけが再確認を省略できる（R19-3）。
    // ヘルパーが拒否する測定不能な形は、すべて「ディスク上にある」リストに残す。
    if (isPathProvablyAbsent(repoRoot, p, ancestorProbes)) continue;
    onDisk.push(p);
  }
  if (onDisk.length === 0) return [];
  // Both identities in the one format this module compares
  // (`revisionIdentities` mirrors the worktree hasher exactly). An unborn
  // HEAD has no tree and answers nothing: no certification, so everything
  // still on disk refuses — over-review is the affordable direction, same
  // as a failed listing.
  //
  // 日本語
  // 両方の識別子を、このモジュールが比較に使う唯一の形式で求める（`revisionIdentities` は
  // 作業ツリー側のハッシュ関数を正確に模している）。まだコミットのない（unborn）HEAD にはツリーが
  // 無く何も答えない: 認証できないので、ディスク上に残るものはすべて拒否になる — 過剰レビューは
  // 許容できる方向であり、一覧取得の失敗時と同じ扱いである。
  const worktree = hashWorktreeFiles(repoRoot, onDisk);
  const head = revisionIdentities(repoRoot, headSha, onDisk);
  // `core.fileMode=false` makes git itself ignore the EXEC bit — the stored
  // tree keeps one mode while the worktree lstat reports another and
  // `git diff HEAD` stays empty. Certifying by the FULL identity then
  // refused every such path (and the stop suppression beside it withheld
  // every stop) over a divergence git does not recognise: fold 100755 into
  // 100644 and compare.
  //
  // The flag is read `--type=bool`, never raw: `--get` echoes the STORED
  // spelling and git accepts `off`/`no`/`0`/`FALSE`, every one of which
  // failed a `!== 'false'` test and silently disabled the fold (R20-1 — the
  // same misreading R18-2 fixed for `core.sparseCheckout`). Only an
  // EXPLICIT false folds: the knob defaults to true, and an unset one must
  // not erase a real exec divergence from the comparison.
  //
  // DISCLOSED, not folded: `core.symlinks=false` erases the file↔symlink
  // TYPE the same way — git materializes a tracked symlink as a regular
  // file, so the worktree side reads `100644:<oid>:<attrs>` against HEAD's
  // `120000:<oid>` and the designed discarded-change shape never certifies
  // (R20-5). A mode fold does NOT close it: the two spellings also differ
  // in whether they carry rendering attributes at all, so folding the mode
  // leaves them unequal, and equalizing the attributes would mean dropping
  // the rendering dimension for that path — trading a bounded over-review
  // for a certification this layer cannot make. The cost is that such a
  // path is re-reviewed every round on repos with the knob off; the
  // direction is the affordable one, as everywhere else here.
  //
  // 日本語
  // `core.fileMode=false` にすると git 自身が実行（EXEC）ビットを無視する — 保存されたツリーは
  // あるモードを保ち、作業ツリーの lstat は別のモードを報告するが、`git diff HEAD` は空のまま。
  // そこで完全な識別子で認証すると、そうしたパスがすべて拒否され（隣の停止抑制もすべての停止を
  // 差し控え）、git 自身が乖離と認めない差のために失敗していた: 100755 を 100644 に畳み込んで
  // （fold して）比較する。
  //
  // このフラグは生の値ではなく `--type=bool` で読む: `--get` は「保存されている綴り」をそのまま
  // 返し、git は `off`/`no`/`0`/`FALSE` を受け付けるが、それらはどれも `!== 'false'` の判定に
  // 落ちて、畳み込みを黙って無効化していた（R20-1 — R18-2 が `core.sparseCheckout` で直したのと
  // 同じ読み違い）。畳み込むのは「明示的な false」のときだけ: この設定の既定は true であり、
  // 未設定の場合に本物の実行ビットの乖離を比較から消してはならない。
  //
  // 畳み込まずに「開示」するもの: `core.symlinks=false` も同じようにファイル↔シンボリックリンクの
  // 種別を消してしまう — git は追跡中のシンボリックリンクを通常ファイルとして展開するので、
  // 作業ツリー側は `100644:<oid>:<attrs>`、HEAD 側は `120000:<oid>` と読まれ、設計上の
  // 「変更破棄」形は決して認証されない（R20-5）。モードの畳み込みではこれは塞げない: 2 つの表記は
  // 描画属性（rendering attributes）を持つかどうかでも異なるので、モードを畳んでも等しくならず、
  // 属性まで揃えるとそのパスの描画という次元を捨てることになる — 上限のある過剰レビューと引き換えに、
  // この層では行えない認証をすることになる。代償は、その設定がオフのリポジトリでそうしたパスが
  // 毎ラウンド再レビューされること。ここの他の箇所と同様、許容できる方向である。
  const foldsExec =
    gitOpt(
      '-C',
      repoRoot,
      'config',
      '--type=bool',
      '--get',
      'core.fileMode',
    ) === 'false';
  const identity = (id: string | undefined): string | undefined =>
    foldsExec && id !== undefined && id.startsWith('100755:')
      ? `100644:${id.slice('100755:'.length)}`
      : id;
  // A path unhashable on the WORKTREE side refuses — unmeasurable is
  // uncertifiable. Submodule gitlinks are no longer that shape: both sides
  // answer `160000:<oid>` for a readable, content-clean submodule (see
  // `gitlinkIdentity` / `revisionIdentities`), so a restored pointer
  // certifies through the ordinary equality below, and a dirty or
  // unreadable one stays UNHASHABLE and refuses — the R20-3/R22-1 pair,
  // closed by making the identity real instead of special-casing the
  // placeholder.
  //
  // 日本語
  // 作業ツリー側でハッシュできないパスは拒否する — 測定できないものは認証できない。
  // サブモジュールの gitlink はもうその形ではない: 読み取り可能で内容がクリーンなサブモジュールは
  // 両側とも `160000:<oid>` を返す（`gitlinkIdentity` / `revisionIdentities` 参照）ので、元に戻した
  // ポインタは下の通常の等価比較で認証され、汚れている／読めないものは UNHASHABLE のまま拒否される —
  // R20-3/R22-1 の組は、プレースホルダーを特別扱いするのではなく識別子を本物にすることで閉じた。
  // 【補足】UNHASHABLE は「ハッシュ不能」を表す番兵値。両側が UNHASHABLE でも等しいとは扱わない
  // ために、2 つ目の条件で明示的に拒否している。
  return onDisk.filter(
    (path) =>
      identity(worktree[path]) !== identity(head[path]) ||
      worktree[path] === UNHASHABLE,
  );
}

/**
 * Why a decided stop is withheld when tracked paths carry a visibility bit —
 * or when the bits themselves could not be enumerated.
 *
 * 日本語
 * 追跡パスに可視性ビット（assume-unchanged / skip-worktree）が付いているとき — あるいはビット自体を
 * 列挙できなかったとき — に、確定停止を差し控える理由の文言を返す。
 * 【補足】引数 invisible が null なら「列挙失敗」、配列ならビット付きパスの一覧。
 */
function invisibleStopRefusal(invisible: string[] | null): string {
  return invisible === null
    ? 'The tracked-file visibility bits could not be enumerated ' +
        '(`git ls-files -v` failed) — a stop is a DECIDED outcome, and a ' +
        'tree the capture cannot measure cannot be decided. Re-run the review.'
    : `${invisible.length} tracked path(s) carry an --assume-unchanged or ` +
        `--skip-worktree bit (e.g. ${display(
          invisible[0].slice(0, 96),
        )}) — \`git diff\` is blind to any edit on them, so no decided stop ` +
        `can be made: the bytes it would certify were read by no round. Clear ` +
        `the bit(s) (\`git update-index --no-assume-unchanged\` / ` +
        `\`--no-skip-worktree\`) and re-run the review.`;
}

/**
 * Why a decided stop is withheld when the round ran with `--no-untracked` —
 * shared by the two incremental stops; the clean-tree stop's exclusion has
 * its own shape-specific sentence. The anchor gate admits no round NARROWER
 * than the cache, so the cached round ran narrow too: neither ever
 * enumerated untracked files, and a brand-new one is invisible to both.
 *
 * 日本語
 * `--no-untracked` で実行されたラウンドで確定停止を差し控える理由 — 2 つのインクリメンタル停止で
 * 共有する。クリーンツリー停止の除外には、その形専用の文言がある。アンカーゲートはキャッシュより
 * 「狭い」ラウンドを受け入れないので、キャッシュを書いたラウンドも狭く実行されていたことになる:
 * どちらも未追跡ファイルを列挙しておらず、まったく新しいファイルは両方から見えない。
 */
function untrackedStopRefusal(): string {
  return (
    'The incremental scope kept nothing to review, but untracked files ' +
    'were not enumerated (--no-untracked) — not by this round and not by ' +
    'the round the cache records — so a brand-new file is invisible to ' +
    'both, and this is NOT a decided nothing-to-review: report the ' +
    'untracked scope under "Not reviewed" and end the round without the ' +
    'stop.'
  );
}

/**
 * Why the cache candidate carries no anchor when tracked paths carry a
 * visibility bit — or when the bits themselves could not be enumerated.
 *
 * 日本語
 * 追跡パスに可視性ビットが付いているとき — あるいはビット自体を列挙できなかったとき — に、
 * キャッシュ候補がアンカーを持たない理由の文言を返す。
 */
function invisibleCandidateRefusal(invisible: string[] | null): string {
  return invisible === null
    ? 'The tracked-file visibility bits could not be enumerated ' +
        '(`git ls-files -v` failed) — the cache candidate carries the ' +
        'findings ledger only, no anchor: one recorded over a tree the ' +
        'capture cannot measure would let ' +
        'a later round certify bytes no round ever read. Re-run the review.'
    : `${invisible.length} tracked path(s) carry an --assume-unchanged or ` +
        `--skip-worktree bit (e.g. ${display(
          invisible[0].slice(0, 96),
        )}) — \`hash-object\` reads the worktree bytes through the bit ` +
        `while \`git diff\` cannot see them, so the cache candidate ` +
        `carries the findings ledger only, no anchor: one would anchor a ` +
        `later round on bytes this round never reviewed. Clear the bit(s) ` +
        `(\`git update-index --no-assume-unchanged\` / ` +
        `\`--no-skip-worktree\`) and re-run the review.`;
}

/**
 * Why the previous round's anchor cannot scope this capture — or null when it
 * can. Every reason is said out loud: an anchor silently ignored looks
 * exactly like an anchor honoured over a full-size diff.
 *
 * 日本語
 * 前回ラウンドのアンカーで今回の取得を絞り込めない理由 — 絞り込めるなら null。どの理由も
 * 必ず口に出す（出力する）: 黙って無視されたアンカーは、フルサイズの diff に対して尊重された
 * アンカーとまったく同じに見えてしまう。
 *
 * 【補足】検査は上から順に行い、最初に該当した理由を返す（早期 return）:
 * 1. ハッシュ中にツリーが動いた → 2. スキップしたファイルがある → 3. キャッシュが無い/読めない →
 * 4. 認証したモデルが今回と違う → 5. ターゲットが違う → 6. 元パス（source）が違う →
 * 7. 今回は未追跡を除外しているが前回は含めていた → 8. stateId の改ざん/破損 →
 * 9. キャッシュにファイル識別子が 1 つも無い → 10. HEAD が動いた →
 * 11. ディスク上にあるのに取得から外れたパスがある。
 * 戻り値の型 `string | null` はユニオン型で、Java なら Optional<String> に相当する使い方。
 * `ReturnType<typeof readLocalCache>` は「関数 readLocalCache の戻り値の型」を型レベルで取り出す
 * TypeScript のユーティリティ型（import は `type` 限定なので実行時には読み込まれない）。
 */
function anchorRefusalReason(
  cache: ReturnType<typeof readLocalCache>,
  /** The identity running THIS round, provider-qualified; empty means none. （今回のラウンドを実行している識別子。プロバイダー修飾付き。空文字は「なし」を意味する） */
  model: string,
  headSha: string | null,
  target: string,
  /** The path `target` was flattened from, when the review names one. （レビューがパスを指定している場合、`target` の平坦化元のパス） */
  source: string | undefined,
  skippedCount: number,
  treeHeldStill: boolean,
  /** Did THIS capture include untracked files? （今回の取得は未追跡ファイルを含んだか） */
  untracked: boolean,
  /**
   * Cached paths still on disk but gone from this capture and not certified
   * by the base HEAD — see `vanishedStillOnDisk`.
   *
   * 日本語
   * キャッシュ済みのパスのうち、ディスク上にはあるが今回の取得から消え、ベースの HEAD でも
   * 認証されないもの — `vanishedStillOnDisk` を参照。
   */
  vanishedStillPresent: readonly string[],
): string | null {
  if (!treeHeldStill) {
    // The hashes this scoping would compare against were computed over a tree
    // that moved while they were being taken — the same uncertainty that
    // withholds the anchor. Withholding only the anchor protects
    // the NEXT round and leaves THIS one wrong: a file whose bytes changed
    // during the hash pass hashes equal to the cached round, `changedSince`
    // reports nothing, and its diff section is sliced out of scope — so the
    // round says "nothing to re-review" over a capture no agent read. The
    // guard's own promise is that no round certifies bytes it never
    // reviewed; that promise is this one's too.
    //
    // 日本語
    // この絞り込みが比較に使うハッシュは、取得中に動いたツリーに対して計算されたものだ — アンカーを
    // 差し控えるのと同じ不確かさである。アンカーだけを差し控えると「次の」ラウンドは守れるが、
    // 「今回」は誤ったままになる: ハッシュ処理中にバイト列が変わったファイルはキャッシュ済み
    // ラウンドと等しいハッシュになり、`changedSince` は何も報告せず、その diff セクションは
    // スコープ外として切り落とされる — その結果、どのエージェントも読んでいない取得について
    // 「再レビュー不要」と言ってしまう。このガード自身の約束は「どのラウンドも、レビューしていない
    // バイト列を認証しない」ことであり、その約束はここにも当てはまる。
    return 'the working tree changed while the capture was being hashed';
  }
  if (skippedCount > 0) {
    // Skipped content is in NO diff and NO hash: with it present, "zero
    // delta" cannot mean "nothing changed", and an incremental round would
    // certify the previous verdict over work the capture explicitly could
    // not read.
    // 日本語: スキップされた内容はどの diff にもどのハッシュにも入っていない。それがある状態では
    // 「差分ゼロ」は「何も変わっていない」を意味できず、インクリメンタルなラウンドは、取得が
    // 明示的に読めなかった作業の上に前回の判定を認証してしまう。
    return `the capture SKIPPED ${skippedCount} file(s) whose content cannot be certified`;
  }
  if (!cache) return MISSING_CACHE;
  if (!certifierMatchesRound(cache.lastModelId, model)) {
    // `display()`: the model id is a string out of the model-written cache
    // file — printed raw, a crafted value forges warning lines or emits
    // terminal escapes. Capped for the same reason.
    // The same-model contract cannot be verified when either side is
    // missing, and an unverifiable contract is a failed one — which is what
    // `certifierMatchesRound` answers for an empty running identity too.
    //
    // 日本語
    // `display()` を使う理由: モデル ID はモデルが書いたキャッシュファイルから来る文字列であり、
    // 生のまま出力すると、細工された値が警告行を偽造したり端末エスケープを出したりできる。
    // 同じ理由で長さも制限する。
    // 「同一モデル」契約は、どちらかの側が欠けていると検証できず、検証できない契約は破られた契約と
    // みなす — 実行中の識別子が空の場合に `certifierMatchesRound` が返すのもそれである。
    // 【補足】`a || 'default'` は a が空文字・null・undefined のとき既定値を使う（`??` は null/undefined のみ）。
    return `the previous local round was reviewed by ${display(
      (cache.lastModelId || 'an unrecorded model').slice(0, 64),
    )}, not ${display(model || 'an unrecorded model')}`;
  }
  if (cache.target !== target) {
    // A cache belonging to another target (a different file-path review)
    // describes a different reviewed scope entirely.
    // 日本語: 別のターゲット（別のファイルパスのレビュー）に属するキャッシュは、まったく別の
    // レビュー範囲を記述している。
    return `the cache belongs to target ${display(cache.target.slice(0, 64))}, not ${display(target)}`;
  }
  if ((cache.source ?? undefined) !== source) {
    // …and the TOKEN alone cannot answer that question, because
    // `safeTarget` is not injective: `src/foo.ts` and `src_foo.ts` flatten to
    // one token, as do `foo.ts`/`.foo.ts` and `foo..bar`/`foo/bar`. Under
    // matching HEAD and identity the token gate passed each file the other's
    // cache — scoping against a state describing a different file, and
    // erasing that file's anchor and open findings on promotion. The capture
    // records the path it flattened; compare that.
    //
    // A cache from before the field carries none, which reads as a mismatch
    // against a file review and costs one full round — the safe direction.
    //
    // 日本語
    // …そしてトークンだけではその問いに答えられない。`safeTarget` は単射（injective）ではないからだ:
    // `src/foo.ts` と `src_foo.ts` は同じトークンに平坦化され、`foo.ts`/`.foo.ts` や
    // `foo..bar`/`foo/bar` も同様である。HEAD と識別子が一致する条件下で、トークンのゲートは
    // 各ファイルに相手のキャッシュを通してしまっていた — 別ファイルを記述する状態に対して絞り込みを
    // 行い、昇格時にはそのファイルのアンカーと未解決の指摘を消してしまう。取得は平坦化した元のパスを
    // 記録しているので、それを比較する。
    //
    // このフィールドより前のキャッシュはそれを持たず、ファイルレビューに対しては不一致と読まれて
    // フルラウンド 1 回分のコストになる — 安全な方向である。
    // 【補足】`cache.source ?? undefined` は null を undefined に正規化してから比較している。
    return `the cache belongs to source path ${display(
      (cache.source ?? 'an unrecorded path').slice(0, 96),
    )}, not ${display(source ?? 'an unrecorded path')}`;
  }
  if (cache.untracked === true && !untracked) {
    // Narrower than the round that wrote it: this capture cannot see the
    // untracked files that one hashed, so their absence from it is scope, not
    // change. Refusing costs a full round; honouring it certifies bytes
    // nobody read.
    // 日本語: キャッシュを書いたラウンドより狭い: 今回の取得は、あのラウンドがハッシュした未追跡
    // ファイルを見られないので、それらが無いのは「範囲」の違いであって「変更」ではない。拒否すれば
    // フルラウンド 1 回分のコスト、受け入れれば誰も読んでいないバイト列を認証することになる。
    return 'this round excludes untracked files the cached round reviewed';
  }
  if (cache.stateId !== stateIdOf(cache.headSha, cache.files)) {
    // Integrity: a shape-valid cache whose hashes were edited without
    // recomputing stateId is not the state any clean round certified.
    // 日本語: 完全性（integrity）の検査: 形は正しいが、stateId を再計算せずにハッシュだけ編集された
    // キャッシュは、どのクリーンなラウンドが認証した状態でもない。
    return 'the cache stateId does not match its own files (tampered or corrupted)';
  }
  if (Object.keys(cache.files).length === 0) {
    // A no-diff round promotes an empty files map, and an empty map
    // certifies nothing: `changedSince` over two empty maps answers
    // "unchanged" under ANY tree state the capture cannot see — an
    // `--assume-unchanged` edit is the live case — so the unchanged stop
    // would decide over bytes no round ever read. An anchor with no
    // identities is not an anchor; the full capture costs one round.
    //
    // 日本語
    // diff の無いラウンドは空の files マップを昇格させるが、空のマップは何も認証しない:
    // 空マップ同士の `changedSince` は、取得から見えないどんなツリー状態でも「変更なし」と答える —
    // `--assume-unchanged` された編集が現実の例 — ので、「変更なし」停止が、どのラウンドも読んで
    // いないバイト列について判定を下してしまう。識別子を持たないアンカーはアンカーではない。
    // フル取得のコストは 1 ラウンド分。
    return 'the cache recorded no file identities, so it cannot certify this round';
  }
  if (cache.headSha !== headSha) {
    // The captured diff is HEAD-vs-worktree: under a moved HEAD the same
    // worktree bytes describe a different change under review.
    // 日本語: 取得した diff は「HEAD 対 作業ツリー」なので、HEAD が動くと同じ作業ツリーのバイト列でも
    // レビュー対象の変更としては別物を表すことになる。
    return 'HEAD moved since the last local round';
  }
  if (vanishedStillPresent.length > 0) {
    // Visibility narrowed without any flag moving — an ignore rule added
    // between rounds is the live case. The path's absence from this capture
    // is scope, not a deletion, and honouring the anchor would stop decided
    // over bytes no round captured.
    // 日本語: フラグが何も動かないまま可視範囲が狭まった — ラウンド間に追加された ignore ルールが
    // 現実の例。そのパスが今回の取得に無いのは範囲の問題であって削除ではなく、アンカーを尊重すると
    // どのラウンドも取得していないバイト列について停止を確定させてしまう。
    return `${
      vanishedStillPresent.length
    } cached path(s) dropped out of this capture while still on disk (e.g. ${display(
      vanishedStillPresent[0].slice(0, 96),
    )})`;
  }
  return null;
}

// 【補足】「キャッシュなし/読めない」の理由文言。runCaptureLocal() 側で `reason === MISSING_CACHE` と
// 同一文字列比較して、台帳のみキャッシュ（ledger-only）向けの文言に差し替えるために定数化している。
const MISSING_CACHE = 'the cache is missing or unreadable';

/**
 * Whether `bytes` is a cache `cache-commit` promoted as the findings ledger
 * alone: a JSON object naming its target and carrying none of the anchor.
 *
 * 日本語
 * `bytes` が、`cache-commit` によって指摘台帳だけとして昇格されたキャッシュかどうか:
 * ターゲットを名指しし、アンカー要素（files / headSha / stateId）を 1 つも持たない JSON オブジェクト。
 * 【補足】`raw: unknown` で受けてから typeof / Array.isArray で絞り込むのは TypeScript の型ガード
 * （type guard）の定石。unknown は any と違い、確認するまでプロパティにアクセスできない安全な型。
 */
function isLedgerOnlyCache(bytes: Buffer | null): boolean {
  if (bytes === null) return false;
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    return false;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return false;
  }
  const c = raw as Record<string, unknown>;
  return (
    typeof c['target'] === 'string' &&
    !('files' in c) &&
    !('headSha' in c) &&
    !('stateId' in c) &&
    // Not an old hand-written PR-shaped template, which names a certifier.
    // 日本語: 認証者を名指しする、古い手書きの PR 形テンプレートではないこと。
    !('lastModelId' in c) &&
    !('lastCommitSha' in c)
  );
}

/**
 * The cache file `--cache` names: the path itself, or — when it names a
 * directory — the same spelling `cachePathFor` writes (`<dir>/<target>.json`
 * for the whole tree, `<dir>/file-<target>-<digest>.json` for a file
 * review). Always a FILE: this value is the plan's published `cachePath`,
 * and Step 8 hands it to `cache-commit --out`, whose target binding reads
 * the basename. A file that does not exist yet reads as "no anchor".
 *
 * 日本語
 * `--cache` が指すキャッシュファイル: パスそのもの、または — ディレクトリを指している場合は —
 * `cachePathFor` が書くのと同じ綴り（ツリー全体なら `<dir>/<target>.json`、ファイルレビューなら
 * `<dir>/file-<target>-<digest>.json`）。常に「ファイル」を返す: この値はプランが公開する
 * `cachePath` であり、Step 8 はこれを `cache-commit --out` に渡し、そちらのターゲット紐付けは
 * ベース名（basename）を読むからである。まだ存在しないファイルは「アンカーなし」と読まれる。
 */
function resolveCachePath(
  given: string,
  target: string,
  source: string | undefined,
): string {
  let isDir: boolean;
  try {
    isDir = statSync(given).isDirectory();
  } catch {
    // Missing. A `.json` name is the caller's cache FILE before its first
    // round. Anything else is the directory the skill passes
    // (`.qwen/review-cache`) before any round created it — a fresh clone, a
    // CI checkout. Returning it unchanged published the DIRECTORY as
    // `cachePath`, `cache-commit` refused it as a cross-target promotion,
    // and nothing on the primary path ever created the directory: every
    // later round full-reviewed with no findings ledger, permanently (R26-2).
    //
    // 日本語
    // 存在しない場合。`.json` で終わる名前は、初回ラウンド前の呼び出し側のキャッシュ「ファイル」。
    // それ以外は、どのラウンドもまだ作成していない時点でスキルが渡すディレクトリ
    // （`.qwen/review-cache`）— 新規クローンや CI のチェックアウトなど。以前は引数をそのまま返して
    // いたため、ディレクトリが `cachePath` として公開され、`cache-commit` はそれをターゲット越えの
    // 昇格として拒否し、主経路のどこもディレクトリを作らなかった: 以降のすべてのラウンドが、
    // 指摘台帳なしのフルレビューを永久に続けることになっていた（R26-2）。
    isDir = !/\.json$/i.test(given);
  }
  // The SAME spelling `cachePathFor` writes. A resolver and a writer that
  // disagree leave the round reporting "the cache is missing or unreadable"
  // over a cache sitting right there — and for a file review they DID, since
  // the namespace split moved the write and left this probe on the old name.
  // 日本語: `cachePathFor` が書くのと「同じ」綴りにする。解決側と書き込み側が食い違うと、キャッシュが
  // すぐそこにあるのにラウンドは「キャッシュが無いか読めない」と報告する — ファイルレビューでは
  // 実際にそうなっていた。名前空間の分割で書き込み先が移ったのに、この探索が古い名前のままだったため。
  return isDir ? join(given, basename(cachePathFor(target, source))) : given;
}

/**
 * Where a target's review cache lives.
 *
 * The whole-tree round keeps `local.json`. A FILE review gets its own
 * namespace and a digest of the source path, because the flattened token
 * alone does not discriminate the subject and the ledger layer has no other
 * key: `safeTarget` is not injective (`src/foo.ts` and `src_foo.ts` flatten
 * to one token, so two file reviews shared one cache and erased each other's
 * findings), and the token space reserves nothing (a root file literally
 * named `local` produced the whole-tree key byte for byte, and one named
 * `pr-<n>` produced PR <n>'s).
 *
 * The anchor gate's `source` check is the second layer, not the first: it can
 * only refuse a cache the round already opened, which leaves the LEDGER —
 * read and written by the orchestrator, not by the gate — sharing the file.
 *
 * Safe to change the spelling of because nothing predicts it any more: the
 * plan publishes this path and every reader takes it from there. A cache
 * under the old name is simply not found, which costs one full round.
 *
 * 日本語
 * ターゲットのレビューキャッシュを置く場所。
 *
 * ツリー全体のラウンドは `local.json` を使う。ファイルレビューは専用の名前空間と元パスの
 * ダイジェストを持つ。平坦化したトークンだけでは対象を判別できず、台帳層には他にキーが無いからだ:
 * `safeTarget` は単射ではなく（`src/foo.ts` と `src_foo.ts` が同じトークンになるので、2 つの
 * ファイルレビューが 1 つのキャッシュを共有し、互いの指摘を消し合っていた）、トークン空間は
 * 何も予約していない（ルート直下に文字どおり `local` という名前のファイルがあると、ツリー全体の
 * キーとバイト単位で一致し、`pr-<n>` という名前なら PR <n> のキーと一致した）。
 *
 * アンカーゲートの `source` 検査は第 2 層であって第 1 層ではない: それはラウンドがすでに開いた
 * キャッシュを拒否できるだけで、台帳 — ゲートではなくオーケストレーターが読み書きする — は
 * ファイルを共有したままになる。
 *
 * もう誰もこの綴りを予測しないので、変更しても安全: プランがこのパスを公開し、すべての読み手は
 * そこから取得する。古い名前のキャッシュは単に見つからず、そのコストはフルラウンド 1 回分。
 * 【補足】ダイジェストは source の SHA-256 の先頭 8 桁（16 進）。衝突回避の目的なので短くてよい。
 */
function cachePathFor(target: string, source: string | undefined): string {
  if (source === undefined) return join(REVIEW_CACHE_DIR, `${target}.json`);
  const digest = createHash('sha256').update(source).digest('hex').slice(0, 8);
  return join(REVIEW_CACHE_DIR, `file-${target}-${digest}.json`);
}

// 【補足】capture-local の本体。handler（ファイル末尾）から、出力パスと --deadline の事前検証の後に
// 呼ばれる。大まかな段階:
//  1. ターゲット導出（--file があれば safeTarget で平坦化）
//  2. 可視性ビットのサンプル取得と diff 取得（計 3 回の取得＋ハッシュで TOCTOU を検出）
//  3. キャッシュ候補（アンカー付き or 台帳のみ）の書き込み
//  4. --cache があればアンカー検証とインクリメンタルスコープ化
//  5. 3 種類の確定停止（clean-tree / unchanged-since-last-round / scope-emptied）の判定と stop.json
//  6. diff・プランレポートの書き出しと、人間/オーケストレーター向けの警告出力
// 戻り値は void で、結果はすべてファイルと標準出力/標準エラーで伝える。
function runCaptureLocal(args: CaptureLocalArgs): void {
  // 【補足】分割代入（destructuring）。`const out = args.out; const file = args.file;` と同じ。
  const { out, file } = args;
  // DERIVED here when a file review does not name one, rather than recomputed
  // by whoever calls this. `qwen review run` pins the artifact name it polls
  // for from the same repo-relative path put through the same `safeTarget`,
  // and the skill used to tell the orchestrator to apply that recipe BY HAND
  // — character-class replacement, no canonicalisation. The two agreed only
  // where the prose derivation happened to: `ln -s src srclink` then
  // `qwen review run srclink/foo.ts` had the parent poll for
  // `qwen-review-src_foo.ts-composed.json` while every child artifact was
  // named `srclink_foo.ts`, so the poll never matched and a review that had
  // already run — and with --comment, already posted — reported no verdict.
  //
  // One deriver, in code, and it runs for EVERY `--file` capture — including
  // one an explicit `--target` rides along on. That combination used to skip
  // the derivation: `sourcePath` stayed undefined, so the cache fell out of
  // the digest namespace, the candidate recorded no `source`, and the gate's
  // source clause degraded to `undefined === undefined` and passed —
  // re-creating the cross-subject cache sharing both exist to close, while
  // the explicit token named artifacts the parent's derived poll never
  // matches anyway. An explicit `--target` names plain (non-file) rounds
  // only; the cache-target gate below compares whatever was used.
  //
  // 日本語
  // ファイルレビューがターゲットを指定しない場合、呼び出し側に再計算させるのではなく、ここで導出
  // する。`qwen review run` は、ポーリングする成果物の名前を、同じリポジトリ相対パスを同じ
  // `safeTarget` に通して固定する。そしてスキルは以前、オーケストレーターにそのレシピを
  // 「手作業で」適用するよう指示していた — 文字クラスの置換だけで、正規化（canonicalisation）なし。
  // 両者が一致するのは、文章による導出がたまたま一致する場合だけだった:
  // `ln -s src srclink` の後に `qwen review run srclink/foo.ts` とすると、親は
  // `qwen-review-src_foo.ts-composed.json` をポーリングし、子の成果物はすべて `srclink_foo.ts` と
  // 命名されたため、ポーリングは永遠に一致せず、すでに実行済みの — `--comment` なら投稿済みの —
  // レビューが「判定なし」と報告された。
  //
  // 導出器はコード内に 1 つだけで、すべての `--file` 取得で実行する — 明示的な `--target` が
  // 一緒に渡された場合も含む。以前はその組み合わせで導出が省略されていた: `sourcePath` が
  // undefined のままになり、キャッシュはダイジェスト名前空間から外れ、候補は `source` を記録せず、
  // ゲートの source 条件は `undefined === undefined` に退化して通過した — 両者が防ぐはずの
  // 「対象をまたいだキャッシュ共有」を再現し、しかも明示トークンで命名された成果物は、親が導出して
  // ポーリングする名前とどのみち一致しない。明示的な `--target` は素の（ファイルでない）ラウンド
  // だけを命名する。下のキャッシュターゲットゲートは、実際に使われた方を比較する。
  // 【補足】`gitOpt(...) ?? '.'` — git コマンドが失敗して null を返したらカレントディレクトリを使う。
  const sourcePath =
    file !== undefined
      ? repoRelativeOf(gitOpt('rev-parse', '--show-toplevel') ?? '.', file).rel
      : undefined;
  const target =
    sourcePath !== undefined ? safeTarget(sourcePath) : args.target;

  // The scratch directory, refused outright when the workspace redirected
  // it — before the capture, so nothing is computed for a round that
  // cannot write (see `ensureReviewTmpDir`).
  // 日本語: 作業用（scratch）ディレクトリ。ワークスペースがそれをリダイレクト（シンボリックリンク等で
  // 付け替え）していれば即座に拒否する — 取得の前に行うので、書き込めないラウンドのために何も
  // 計算しない（`ensureReviewTmpDir` 参照）。
  ensureReviewTmpDir('capture-local');

  // Visibility-bit sample 0 — BEFORE the first capture. The oracle rides the
  // same both-endpoints discipline as the diffs and hashes below: sampled
  // only after the loop, a bit set through every diff pass and cleared just
  // before the one query read clean while the captured diffs were blind to
  // the edit it hid — the candidate then certified bytes no pass ever
  // showed. Bracketing narrows that to a set-AND-cleared toggle inside one
  // inter-sample gap, the same honest-tightening the capture loop claims
  // for itself.
  //
  // 日本語
  // 可視性ビットのサンプル 0 — 最初の取得の「前」に取る。このオラクル（判定器）は、下の diff と
  // ハッシュと同じ「両端点」の規律に乗る: ループの後でだけサンプリングしていた頃は、すべての diff
  // 処理の間ずっと立っていて、1 回の問い合わせの直前に下ろされたビットはクリーンと読まれ、
  // 一方で取得した diff はそのビットが隠す編集を見られなかった — その候補は、どの処理も表示しな
  // かったバイト列を認証した。挟み込む（bracketing）ことで、それを「サンプル間の 1 つの隙間の中で
  // 立てて、かつ下ろす」トグルにまで狭める。取得ループが自分について主張しているのと同じ、
  // 正直な「締め付け」である（証明ではない）。
  // 【補足】`Array<string[] | null>` — 各要素は「ビット付きパスの配列」または「列挙失敗(null)」。
  const invisibleSamples: Array<string[] | null> = [
    invisibleTrackedPaths(gitOpt('rev-parse', '--show-toplevel') ?? '.'),
  ];
  const capture = captureLocalDiff({
    file,
    includeUntracked: args.untracked,
  });

  // `--out` is the caller's directory, not the scratch one: `--out
  // reports/plan.json` is a legal request that answering with the temp dir
  // turned into an ENOENT from `writeFileSync`.
  // 日本語: `--out` は呼び出し側のディレクトリであって作業用ディレクトリではない:
  // `--out reports/plan.json` は正当な要求で、それに一時ディレクトリで応えると `writeFileSync` の
  // ENOENT になっていた。
  mkdirSync(dirname(resolve(out)), { recursive: true });

  // 【補足】diff 全体からチャンク分割プランを作る。capture.diff は Buffer（バイト列）なので UTF-8 で文字列化。
  const fullPlan = buildDiffPlan(capture.diff.toString('utf8'));

  // The content anchor for the NEXT round: hash every captured file's current
  // bytes (`hash-object` without `-w` — computes, writes nothing) plus the
  // HEAD this diff was based against. Written on every run, incremental or
  // not, full-capture fallback or not: the candidate records what THIS round
  // reviewed, and Step 8 promotes it to `.qwen/review-cache/` only on a clean
  // high-effort end — the same division of labour as the PR cache.
  //
  // 日本語
  // 「次の」ラウンドのための内容アンカー: 取得した各ファイルの現在のバイト列をハッシュし
  // （`-w` なしの `hash-object` — 計算するだけで何も書き込まない）、この diff の基準になった HEAD も
  // 加える。インクリメンタルかどうか、フル取得へのフォールバックかどうかに関係なく、毎回書く:
  // 候補は「今回の」ラウンドがレビューしたものを記録し、Step 8 はクリーンな high effort の終了時に
  // だけ、それを `.qwen/review-cache/` に昇格させる — PR キャッシュと同じ役割分担。
  const headSha = capture.unbornHead
    ? null
    : gitOpt('-C', capture.repoRoot, 'rev-parse', 'HEAD');
  // A rename section names only its NEW side, so the deleted SOURCE would go
  // unhashed and two captures differing only in which head file git paired as
  // the source would compare as "no changes".
  //
  // LIVE, not defensive. An earlier version of this comment claimed the
  // opposite on the strength of a measurement that did not hold: the pinned
  // flags include `--find-renames` (`lib/diff-flags.ts`), and the capture's
  // own command over a staged `git mv` renders one rename section, not two —
  // `similarity index 100%` for a pure move and `95%` for a move with a small
  // edit. Local plans therefore DO carry `renameFrom`, which is what makes
  // the slice filter below a live fix rather than a spare part.
  //
  // 日本語
  // リネームのセクションは「新しい」側の名前しか持たないので、削除された「元」のファイルは
  // ハッシュされないままになり、git がどの HEAD 側ファイルを元として対応付けたかだけが異なる 2 つの
  // 取得が「変更なし」と比較されてしまう。
  //
  // これは防御的なコードではなく、実際に効いている。このコメントの以前の版は、成り立たなかった
  // 計測を根拠に逆のことを主張していた: 固定フラグには `--find-renames` が含まれ
  // （`lib/diff-flags.ts`）、ステージ済みの `git mv` に対する取得コマンドは 2 つではなく 1 つの
  // リネームセクションを出力する — 純粋な移動なら `similarity index 100%`、小さな編集を伴う移動なら
  // `95%`。したがってローカルのプランは `renameFrom` を実際に持ち、それが下のスライスフィルタを
  // 予備部品ではなく実際の修正にしている。
  // 【補足】`[...new Set([...])]` は重複除去してから配列に戻す JS の定番イディオム。
  // flatMap は各要素を 0 個以上の要素に展開して平坦化する（Java の Stream.flatMap 相当）。
  const planPaths = [
    ...new Set([
      ...fullPlan.files.flatMap((f) =>
        f.renameFrom && f.renameFrom !== f.path
          ? [f.path, f.renameFrom]
          : [f.path],
      ),
      // A FILE review's subject enters the anchor even with NO diff section.
      // Without it the no-diff shape promotes an empty files map, and an
      // `--assume-unchanged` edit on the subject then hides from
      // `git diff HEAD` while `hash-object` reads through the bit — hashing
      // the subject keeps the next round's comparison honest instead of
      // certifying "unchanged since last round" over bytes nobody read.
      //
      // …but a DIRECTORY subject is not hashable, and `qwen review <dir>`
      // is a supported entrance. Recorded, it lands in every candidate as
      // UNHASHABLE — which never equals itself — so `changedSince` reports
      // the directory every round, `stateChanged` is never empty, and the
      // `unchanged-since-last-round` stop is unreachable for that target
      // for ever (R20-2), while the round prints "could not be hashed on
      // either side" about the user's own subject. Its FILES are already
      // in `fullPlan.files`; the directory itself carries no bytes to
      // certify. Only a confirmed directory is skipped: an lstat that
      // fails leaves the subject in, which is the pre-existing coverage.
      //
      // 日本語
      // ファイルレビューの対象は、diff セクションが「無くても」アンカーに入れる。入れないと、diff が
      // 無い形では空の files マップが昇格され、対象への `--assume-unchanged` 編集は `git diff HEAD`
      // から隠れる一方で `hash-object` はビット越しに読む — 対象をハッシュしておけば、誰も読んで
      // いないバイト列について「前回から変更なし」と認証するのではなく、次ラウンドの比較を正直に保てる。
      //
      // …ただしディレクトリの対象はハッシュできず、`qwen review <dir>` はサポートされた入口である。
      // 記録すると、すべての候補に UNHASHABLE として入り — それは自分自身とも等しくならない —
      // `changedSince` は毎ラウンドそのディレクトリを報告し、`stateChanged` は決して空にならず、
      // そのターゲットでは `unchanged-since-last-round` 停止に永遠に到達できなくなる（R20-2）。
      // しかもラウンドはユーザー自身の対象について「どちらの側でもハッシュできなかった」と表示する。
      // そのディレクトリ内のファイルはすでに `fullPlan.files` に入っており、ディレクトリ自体には
      // 認証すべきバイト列が無い。スキップするのはディレクトリと確認できた場合だけ: lstat が
      // 失敗したら対象を残す。それが従来のカバレッジである。
      // 【補足】`...(cond ? [x] : [])` は条件付きで配列要素を追加するスプレッド構文のイディオム。
      ...(sourcePath !== undefined &&
      !isDirectorySubject(capture.repoRoot, sourcePath)
        ? [sourcePath]
        : []),
    ]),
  ];
  const hashes = hashWorktreeFiles(capture.repoRoot, planPaths);
  // TOCTOU guard: the diff was snapshotted before the hashes were computed,
  // and an editor save landing in that window makes the candidate certify
  // bytes THIS round never reviewed — the one uncertainty in this module
  // that failed OPEN. Differing bytes withhold the anchor (the plan still
  // reviews the FIRST capture) AND refuse this round's own incremental
  // scoping, which reads the very same hashes — see `anchorRefusalReason`'s
  // first clause. The cost is a full-range review now and no anchor next
  // round.
  //
  // BOTH endpoints are re-read, the diff and the hashes, because the hash
  // pass sits BETWEEN the two diff snapshots and a write that straddles it
  // is invisible to the diffs alone. Capture B0 → autosave writes B1 → the
  // hashes read B1 → undo restores B0 → the re-capture reads B0: the two
  // diffs agree, and the candidate certifies B1's identity for a round that
  // reviewed B0. The earlier note here had this backwards — it called a
  // same-bytes revert harmless and a different-bytes revert the uncatchable
  // one, when a different-bytes revert moves the endpoints and IS caught,
  // and the same-bytes straddle is what poisons the hashes. "No editor does
  // that by accident" is no answer to an autosave racing an undo.
  //
  // THREE consecutive states, not two, and the two kinds interleaved.
  //
  // Pairwise agreement never tied a capture to the hashes recorded beside
  // it: sampling B0 H0 B1 H1 and asking only "B0 == B1" and "H0 == H1"
  // passes for three phase-aligned writes — X→Y before the hash pass, Y→X
  // before the re-capture, X→Y after it. Both checks hold, `treeHeldStill`
  // is true, and the candidate certifies Y's identity for a round that
  // reviewed X. Promoted, the next round compares cache Y against tree Y,
  // finds no delta and says "No changes" over bytes no round ever read —
  // the exact promise this guard exists to keep.
  //
  // Interleaved sampling does not make that impossible; nothing short of
  // holding the tree still can, and this module cannot. It raises the price
  // from three timed writes to five, and every write has to land in a
  // window bounded by the neighbouring sample of the OTHER kind. The
  // honest description is a tightened sample, not a proof — and every
  // failure of it withholds the anchor, so the cost of being wrong is a
  // full round, never a false certification.
  //
  // The extra pass is one more `git diff` and one more batched
  // `hash-object` over paths already read twice.
  //
  // 日本語
  // TOCTOU（Time-Of-Check to Time-Of-Use、検査と使用の間の競合）ガード: diff はハッシュ計算より
  // 前にスナップショットされており、その隙間にエディタの保存が入ると、候補は「今回の」ラウンドが
  // レビューしていないバイト列を認証してしまう — このモジュールで唯一、開いた側（fail open）に
  // 倒れていた不確かさである。バイト列が異なればアンカーを差し控え（プランは「最初の」取得を
  // レビューする）、さらに今回のラウンド自身のインクリメンタルなスコープ化も拒否する。そちらも
  // まったく同じハッシュを読むからだ — `anchorRefusalReason` の最初の条件を参照。代償は、今回の
  // 全範囲レビューと、次ラウンドでアンカーが無いこと。
  //
  // diff とハッシュの「両方の」端点を読み直す。ハッシュ処理は 2 つの diff スナップショットの
  // 「間」にあり、それをまたぐ書き込みは diff だけでは見えないからだ。取得 B0 → 自動保存が B1 を
  // 書く → ハッシュが B1 を読む → アンドゥで B0 に戻る → 再取得が B0 を読む: 2 つの diff は一致し、
  // 候補は B0 をレビューしたラウンドに対して B1 の識別子を認証する。以前ここにあった注記は逆だった —
  // 同じバイト列への巻き戻しを無害、異なるバイト列への巻き戻しを捕捉不能と書いていたが、実際は
  // 異なるバイト列への巻き戻しは端点を動かすので捕捉「される」し、同じバイト列でまたぐ方がハッシュを
  // 汚染する。「エディタが偶然そんなことはしない」は、自動保存とアンドゥの競合への答えにならない。
  //
  // 連続する状態を 2 つではなく「3 つ」取り、2 種類（diff とハッシュ）を交互に並べる。
  //
  // 対ごとの一致では、取得とその隣に記録されたハッシュは結び付かなかった: B0 H0 B1 H1 とサンプルし
  // 「B0 == B1」と「H0 == H1」だけを問うと、位相の揃った 3 回の書き込みで通ってしまう —
  // ハッシュ処理の前に X→Y、再取得の前に Y→X、その後に X→Y。両方の検査が成り立ち、
  // `treeHeldStill` は true になり、候補は X をレビューしたラウンドに対して Y の識別子を認証する。
  // 昇格されると、次のラウンドはキャッシュ Y とツリー Y を比較し、差分なしと判断して、どのラウンドも
  // 読んでいないバイト列について「変更なし」と言う — このガードが守るために存在する約束そのもの。
  //
  // 交互サンプリングでもそれは不可能にはならない。ツリーを静止させる以外に方法はなく、このモジュール
  // にはそれができない。代わりに、必要な時刻を合わせた書き込みを 3 回から 5 回に引き上げ、しかも
  // 各書き込みは「もう一方の種類」の隣接サンプルで区切られた窓の中に収まらなければならない。
  // 正直に言えば「締め付けたサンプリング」であって証明ではない — そして失敗すれば必ずアンカーを
  // 差し控えるので、誤ったときの代償はフルラウンドであり、誤った認証には決してならない。
  //
  // 追加の処理は、`git diff` 1 回と、すでに 2 回読んだパスに対するバッチ化された `hash-object` 1 回。
  // 【補足】つまり取得 0 + ハッシュ 0 の後、ループで (取得, ハッシュ, 可視性ビット) を 2 回繰り返し、
  // 計 3 組を集めて全組が一致するかを treeHeldStill として判定する。
  const captures = [capture.diff];
  const skippedPasses = [capture.skipped];
  const hashPasses = [hashes];
  for (let i = 0; i < 2; i++) {
    const re = captureLocalDiff({ file, includeUntracked: args.untracked });
    captures.push(re.diff);
    // The re-captures' SKIPPED lists ride the comparison too: a file that
    // enters the tree inside the window and lands in a skip class (over the
    // cap, binary, an embedded repo, the budget) is in no capture's diff
    // BYTES, so the byte comparison alone reads "held still" while two of
    // the three captures explicitly skipped content — and every stop gate
    // reads only capture 0's skipped list (R21-2). Skip-set movement is
    // tree movement.
    //
    // 日本語
    // 再取得の SKIPPED リストも比較に含める: 窓の中でツリーに入り、スキップ分類（サイズ上限超過、
    // バイナリ、埋め込みリポジトリ、予算超過）に落ちたファイルは、どの取得の diff のバイト列にも
    // 現れないので、バイト比較だけでは「静止していた」と読まれる一方、3 回の取得のうち 2 回は
    // 明示的に内容をスキップしている — しかも停止ゲートはどれも取得 0 のスキップリストしか読まない
    // （R21-2）。スキップ集合の変化もツリーの変化である。
    skippedPasses.push(re.skipped);
    hashPasses.push(hashWorktreeFiles(capture.repoRoot, planPaths));
    // Visibility-bit samples 1 and 2 — interleaved with the re-captures for
    // the same reason the hashes are: see sample 0 above.
    // 日本語: 可視性ビットのサンプル 1 と 2 — ハッシュと同じ理由で再取得と交互に取る（上のサンプル 0 参照）。
    invisibleSamples.push(invisibleTrackedPaths(capture.repoRoot));
  }
  const skipSet = (list: readonly SkippedFile[]): string =>
    JSON.stringify(list.map((f) => f.path).sort());
  const treeHeldStill =
    captures.every((d) => d.equals(captures[0])) &&
    skippedPasses.every((l) => skipSet(l) === skipSet(skippedPasses[0])) &&
    // `movedSince`, not `changedSince`: a path unhashable on both reads did
    // not move between them, and treating it as a move would withhold the
    // anchor on every round holding a pending deletion — the same
    // conflation that made the convergence stop unreachable.
    // 日本語: `changedSince` ではなく `movedSince` を使う: 2 回の読み取りの両方でハッシュできなかった
    // パスは、その間に「動いて」はいない。それを動いたと扱うと、保留中の削除を含むすべてのラウンドで
    // アンカーを差し控えることになる — 収束停止を到達不能にしたのと同じ混同である。
    // 【補足】`d.equals(...)` は Node.js の Buffer 同士のバイト比較。skipSet はパス一覧をソートして
    // JSON 文字列化し、順序に依存しない集合比較にしている。
    hashPasses.every((h) => movedSince(hashPasses[0], h).length === 0);
  // Read ONCE, above the candidate that records it and the decision that
  // withholds it: the two must be the same answer, and reading twice made
  // the invariant ("a written candidate's `lastModelId` is never empty")
  // hold by coincidence rather than by construction. `fetch-pr` samples it
  // at the round's start for the same reason.
  // 日本語: 1 回だけ読み、それを記録する候補と、それを差し控える判断の両方の上に置く: 両者は
  // 同じ答えでなければならず、2 回読んでいた頃は不変条件（「書き込まれた候補の `lastModelId` は
  // 決して空でない」）が構造的にではなく偶然に成り立っていた。`fetch-pr` も同じ理由でラウンド開始時に
  // サンプリングしている。
  // 【補足】roundModelIdFrom（./lib/round-model.ts）は環境変数 QWEN_CODE_MODEL_IDENTITY から
  // ランタイムが公開したモデル識別子（`<model>@<authType+baseUrl のダイジェスト>`）を読み、
  // それが空なら素のモデル ID（QWEN_CODE_MODEL）にフォールバックする。両方空なら ''。
  const roundModelId = roundModelIdFrom(process.env);
  const candidate: LocalCacheCandidate = {
    v: 1,
    target,
    headSha,
    files: hashes,
    stateId: stateIdOf(headSha, hashes),
    // Recorded HERE, from the identity the runtime published, rather than
    // merged in by Step 8 from `{{model}}`. `{{model}}` interpolates the BARE
    // model id while `roundModelIdFrom` is provider-qualified
    // (`<model>@<digest of authType + baseUrl>`), so two provider
    // configurations exposing one model name wrote — and compared — equal,
    // and each passed the other's gate. That is the identity-channel class
    // the PR flow closed by moving the comparison into the command; a local
    // round is the same contract ("an anchor is honoured only under the model
    // whose clean verdict certified it"). Never empty: when the runtime
    // published nothing the key is OMITTED, and `cache-commit` promotes such
    // a candidate as the findings ledger alone, with no anchor state. It is
    // not withheld — a local or file round posts no marker, so this
    // candidate is the ONLY write path its findings ledger has, and a
    // withheld one made the next round re-file every open Critical.
    //
    // 日本語
    // Step 8 が `{{model}}` からマージするのではなく、ランタイムが公開した識別子から「ここで」
    // 記録する。`{{model}}` は素のモデル ID を埋め込むが、`roundModelIdFrom` はプロバイダー修飾付き
    // （`<model>@<authType + baseUrl のダイジェスト>`）なので、同じモデル名を公開する 2 つの
    // プロバイダー設定が等しい値を書き込み — 比較し — 互いのゲートを通過していた。これは PR フローが
    // 比較をコマンド内に移すことで閉じた「識別子チャネル」の問題と同じ類であり、ローカルラウンドも
    // 同じ契約である（「アンカーは、そのクリーンな判定で認証したモデルの下でのみ尊重される」）。
    // 決して空にはしない: ランタイムが何も公開しなかった場合はキー自体を「省略」し、`cache-commit` は
    // そうした候補を、アンカー状態なしの指摘台帳だけとして昇格させる。差し控えはしない — ローカル／
    // ファイルラウンドはマーカーを投稿しないので、この候補が指摘台帳の「唯一の」書き込み経路であり、
    // 差し控えると次のラウンドが未解決の Critical をすべて再提出することになっていた。
    ...(roundModelId !== '' ? { lastModelId: roundModelId } : {}),
    // What this round could SEE. A later round that sees less cannot certify
    // this one's state: with `--no-untracked` (or a `.gitignore` entry added
    // between rounds) the untracked block never runs and records no `skipped`
    // entries, so a cached untracked path reads as VANISHED rather than
    // out-of-scope — the slice keeps nothing and the round stops decided over
    // bytes it never captured. The stop does not advance the cache, so every
    // later narrow round repeats it.
    //
    // 日本語
    // このラウンドが「見えた」範囲。より少なくしか見えない後のラウンドは、このラウンドの状態を
    // 認証できない: `--no-untracked`（またはラウンド間に追加された `.gitignore` エントリ）では
    // 未追跡ブロックが実行されず `skipped` エントリも記録されないので、キャッシュされた未追跡パスは
    // 範囲外ではなく「消えた」と読まれる — スライスは何も残さず、ラウンドは取得していないバイト列に
    // ついて停止を確定させる。停止はキャッシュを進めないので、以降の狭いラウンドはすべてそれを繰り返す。
    untracked: args.untracked !== false,
    // The path the target token was FLATTENED from, when there is one.
    // 日本語: ターゲットトークンの平坦化元のパス（ある場合）。
    // `safeTarget` は単射ではない: `src/foo.ts` と `src_foo.ts` はどちらも `src_foo.ts` に、
    // `foo.ts`/`.foo.ts` や `foo..bar`/`foo/bar` も同様に平坦化される。この PR で初めてレビュー
    // キャッシュをそのトークンでキー付けしたので、トークンだけを比較する下のゲートでは異なる 2 つの
    // ファイルを区別できなかった: `src_foo.ts` のレビューが `src/foo.ts` のキャッシュを受け入れ、
    // 別ファイルを記述する状態に対して絞り込み、昇格させると最初のファイルのアンカーと未解決の
    // 指摘を消していた。
    //
    // `safeTarget` is not injective: `src/foo.ts` and `src_foo.ts` both
    // flatten to `src_foo.ts`, as do `foo.ts`/`.foo.ts` and
    // `foo..bar`/`foo/bar`. This PR newly keys the review cache by that
    // token, so the gate below — comparing tokens alone — could not tell two
    // different files apart: a review of `src_foo.ts` accepted `src/foo.ts`'s
    // cache, scoped against a state describing another file, and promoting it
    // erased the first file's anchor and its open findings.
    ...(sourcePath !== undefined ? { source: sourcePath } : {}),
  };
  // The visibility-bit oracle — every stop is a claim that nothing in the
  // tree needs review, and the candidate records the identity of the tree
  // this round reviewed; `git diff` is blind to the marked paths, so the
  // three stops AND the candidate write are conditioned on the enumeration
  // coming back clean AT EVERY SAMPLE POINT: the three bracketing samples
  // taken alongside the captures above, plus a final one here after the
  // loop. A bit visible at ANY of them withholds (the union is reported),
  // and a single failed enumeration withholds everything — the same
  // fail-closed lean as one unhashable path.
  //
  // 日本語
  // 可視性ビットのオラクル — すべての停止は「ツリーにレビューが必要なものは無い」という主張であり、
  // 候補はこのラウンドがレビューしたツリーの識別子を記録する。`git diff` はビット付きのパスを
  // 見られないので、3 つの停止と候補の書き込みは、列挙が「すべてのサンプル時点で」クリーンで
  // あることを条件とする: 上で取得と並べて取った 3 つの挟み込みサンプルと、ループ後のここでの
  // 最終サンプル。どれか 1 つでもビットが見えれば差し控え（和集合を報告する）、列挙が 1 回でも
  // 失敗すればすべてを差し控える — ハッシュ不能なパスが 1 つある場合と同じ fail closed の傾け方。
  // 【補足】invisibleBits は遅延評価（初回呼び出し時に 1 回だけ取得）のためのメモ。
  // `string[] | null | undefined` の 3 状態で「未取得 / 列挙失敗 / 取得済み」を区別している。
  let invisibleBits: string[] | null | undefined;
  const invisibleTracked = (): string[] | null => {
    if (invisibleBits === undefined) {
      invisibleBits = invisibleTrackedPaths(capture.repoRoot);
    }
    if (invisibleBits === null || invisibleSamples.some((v) => v === null)) {
      return null;
    }
    return [
      ...new Set([
        ...invisibleSamples.flatMap((v) => v ?? []),
        ...invisibleBits,
      ]),
    ];
  };
  const invisibleCertified = (): boolean => {
    const inv = invisibleTracked();
    return inv !== null && inv.length === 0;
  };
  const candidatePath = tmpFile(target, 'cache-candidate.json');
  // The field rides the plan ONLY when this round's own candidate was
  // written: Step 8 keys its cache-commit branch on the field's presence,
  // and announcing a path the write never reached would send it promoting
  // a stale candidate from an earlier round.
  // 日本語: このフィールドは、このラウンド自身の候補が書き込まれた場合に「だけ」プランに載せる:
  // Step 8 は cache-commit の分岐をこのフィールドの有無で決めており、書き込みが届かなかったパスを
  // 告知すると、以前のラウンドの古い候補を昇格させてしまう。
  let cacheCandidatePath: string | undefined;
  let cacheCandidateStateId: string | undefined;
  // Read the cache BEFORE the candidate write: the dropped-out-while-on-disk
  // set gates that write (below), and computing it after let a refused
  // anchor's round write a candidate that silently OMITTED the dropped path
  // — Step 8 promoted the omission, and two rounds later a scope-emptied
  // stop certified bytes no round read (R23). Empty when no `--cache`
  // scoped this round; the scoping branch below reuses these values.
  // 日本語: 候補の書き込みの「前に」キャッシュを読む: 「ディスク上にあるのに取得から外れた」集合が
  // その書き込みを制御する（下記）ので、それを書き込み後に計算していた頃は、アンカーを拒否された
  // ラウンドが、外れたパスを黙って「省いた」候補を書いていた — Step 8 はその省略を昇格させ、
  // 2 ラウンド後にスコープ空停止が、どのラウンドも読んでいないバイト列を認証した（R23）。
  // `--cache` がこのラウンドを絞り込んでいなければ空。下の絞り込み分岐はこれらの値を再利用する。
  const cachePathEarly =
    args.cache !== undefined
      ? resolveCachePath(args.cache, target, sourcePath)
      : null;
  // ONE read of the ledger's bytes: the stop DECISION below parses this
  // buffer and the stop stamp hashes the SAME buffer — a second disk read
  // at stamp time let a concurrent round's ledger rewrite land in the
  // decision→stamp window and be baked into the stamp, invisible to the
  // compose fence (which then verified a baseline the decision never
  // consulted). Raw bytes are kept beside the parse because the stamp is
  // sha256 of the FILE's bytes, malformed JSON included — the parse
  // fail-quiets, the hash must not.
  //
  // 日本語
  // 台帳のバイト列は「1 回だけ」読む: 下の停止の「判定」はこのバッファをパースし、停止スタンプは
  // 「同じ」バッファをハッシュする — スタンプ時に 2 回目のディスク読み取りをしていた頃は、並行する
  // ラウンドによる台帳の書き換えが「判定→スタンプ」の窓に入り込んでスタンプに焼き込まれ、compose の
  // フェンス（fence、整合性検査）からは見えなかった（フェンスは判定が参照していない基準を検証して
  // いた）。パース結果の隣に生のバイト列も保持するのは、スタンプが不正な JSON も含めた「ファイルの」
  // バイト列の sha256 だからである — パースは失敗しても静かに済ませるが、ハッシュはそうしてはならない。
  let cacheEarlyBytes: Buffer | null = null;
  if (cachePathEarly !== null) {
    try {
      cacheEarlyBytes = readFileSync(cachePathEarly);
    } catch {
      // No cache file — the decision sees no anchor and the stamp is null.
      // 日本語: キャッシュファイルなし — 判定はアンカー無しと見なし、スタンプは null になる。
    }
  }
  const cacheEarly =
    cacheEarlyBytes === null ? null : readLocalCacheFromBytes(cacheEarlyBytes);
  const vanishedPresent: readonly string[] =
    cacheEarly === null
      ? []
      : vanishedStillOnDisk(
          capture.repoRoot,
          headSha,
          cacheEarly.files,
          hashes,
        );
  // The same uncertainty that withholds a decided stop withholds the
  // anchor: `hash-object` reads the worktree bytes THROUGH a set
  // assume-unchanged/skip-worktree bit while `git diff` cannot see them, so
  // the hashes above record the identity of bytes this round's diff never
  // showed. Promoted, the unread bytes become anchor state — and when the
  // bit is cleared between rounds keeping the bytes, every comparison finds
  // no change, every visibility gate reads clean, and the unchanged-since
  // stop certifies them: a loop deciding "nothing to re-review" over bytes
  // no round ever read. A cached path dropped out while still on disk is
  // the same uncertainty from the other side: this capture cannot SEE the
  // path, so the candidate would record its absence as reviewed state.
  //
  // 日本語
  // 確定停止を差し控えるのと同じ不確かさが、アンカーも差し控えさせる: `hash-object` は
  // assume-unchanged/skip-worktree ビットを「通り抜けて」作業ツリーのバイト列を読むが、`git diff` は
  // それを見られない。したがって上のハッシュは、今回の diff が一度も表示しなかったバイト列の識別子を
  // 記録している。昇格されると、読まれていないバイト列がアンカー状態になる — そしてラウンド間で
  // バイト列を保ったままビットが下ろされると、どの比較も変化を見つけず、どの可視性ゲートもクリーンと
  // 読み、「前回から変更なし」停止がそれを認証する: どのラウンドも読んでいないバイト列について
  // 「再レビュー不要」と判定し続けるループになる。ディスク上にあるのに外れたキャッシュ済みパスは、
  // 同じ不確かさの反対側である: 今回の取得はそのパスを「見られない」ので、候補はその不在を
  // レビュー済みの状態として記録してしまう。
  const invisible = invisibleTracked();
  const candidateWritten =
    treeHeldStill &&
    invisible !== null &&
    invisible.length === 0 &&
    vanishedPresent.length === 0;
  // Not anchorable is not nothing to persist. A local or file round posts no
  // marker, so this candidate is the ONLY write path its findings ledger
  // has: withholding it on these three conditions made every Critical first
  // filed in such a round miss the cache — for as long as the condition held,
  // which for a dropped-out-while-on-disk path is every round until the
  // ignore rule or the file changes (#12657). So the round writes a
  // candidate carrying no anchor state at all, which `cache-commit` promotes
  // as the ledger alone (the same shape an identity-less capture gets).
  // Promoted, it replaces the previous cache's anchor too — correctly: that
  // anchor paired with this round's ledger would claim a verdict nobody gave.
  //
  // One consequence to know: the dropped-out-while-on-disk branch fires once,
  // not every round. With no anchor promoted, the next round has no cached
  // set for the path to drop out of, reviews in full, and writes an anchored
  // candidate that simply does not list the hidden path. That is the shape
  // R23 refused ON TOP OF an anchor that still certified the path — here no
  // anchor certifies it, the round read everything it could see, and when
  // the path becomes visible again it is new to the cache and in scope.
  //
  // Its `stateId` lives in its own namespace: `--state-id` binds the
  // promotion to this round's file, and a concurrent anchored round over the
  // same content computes the bare id — which must never pass for this one,
  // nor this one for it.
  //
  // 日本語
  // アンカーを張れないことは、永続化するものが何も無いことではない。ローカル／ファイルラウンドは
  // マーカーを投稿しないので、この候補が指摘台帳の「唯一の」書き込み経路である: これら 3 条件で
  // 差し控えていた頃は、そうしたラウンドで初めて提出された Critical がすべてキャッシュから漏れていた
  // — 条件が続く限りずっと。ディスク上にあるのに外れたパスの場合、それは ignore ルールかファイルが
  // 変わるまで毎ラウンドである（#12657）。そこでラウンドはアンカー状態をまったく持たない候補を書き、
  // `cache-commit` はそれを台帳だけとして昇格させる（識別子を持たない取得が受けるのと同じ形）。
  // 昇格されると以前のキャッシュのアンカーも置き換える — それが正しい: そのアンカーと今回の台帳を
  // 組にすると、誰も下していない判定を主張することになる。
  //
  // 知っておくべき帰結: 「ディスク上にあるのに外れた」分岐は毎ラウンドではなく 1 回だけ発火する。
  // アンカーが昇格されないので、次のラウンドにはそのパスが外れる元のキャッシュ集合が無く、
  // フルレビューを行い、隠れたパスを単に列挙しないアンカー付き候補を書く。それは R23 が
  // 「そのパスをまだ認証しているアンカーの上に」重ねることを拒否した形である — ここではどの
  // アンカーもそれを認証せず、ラウンドは見えるものをすべて読み、パスが再び見えるようになれば
  // キャッシュにとって新規なのでスコープに入る。
  //
  // その `stateId` は専用の名前空間に置く: `--state-id` は昇格をこのラウンドのファイルに結び付け、
  // 同じ内容に対する並行のアンカー付きラウンドは素の ID を計算する — それがこちらとして通っては
  // ならず、こちらがそれとして通ってもならない。
  // 【補足】ネストした三項演算子で、台帳のみになった理由を優先順に 1 つ選んでいる。
  const ledgerOnlyReason = !treeHeldStill
    ? 'the working tree changed while the capture was being hashed'
    : invisible === null
      ? 'the tracked-file visibility bits could not be enumerated'
      : invisible.length > 0
        ? 'tracked-file visibility bits hide bytes from the diff'
        : `${vanishedPresent.length} cached path(s) dropped out of this ` +
          'capture while still on disk';
  const ledgerOnlyCandidate = {
    v: 1,
    target,
    ...(sourcePath !== undefined ? { source: sourcePath } : {}),
    stateId: `ledger-${candidate.stateId}`,
    ledgerOnly: ledgerOnlyReason,
  };
  const written = candidateWritten ? candidate : ledgerOnlyCandidate;
  // Guarded as a whole, like the PR flow's candidate write and for the
  // reason that one states: a convenience artefact must never take the
  // round with it. The refusal below arrives AFTER the capture, the
  // hashing and the plan are all done; letting it escape `runCaptureLocal`
  // — which the yargs handler does not catch — exited non-zero with no
  // plan, no report and no diff, over a check whose whole cost is supposed
  // to be the next round's anchor. The pre-guard code wrote here with a
  // plain `writeFileSync` and could not fail this way at all.
  //
  // 日本語
  // PR フローの候補書き込みと同様、全体をガードする。理由もそちらに書かれているとおり:
  // 便利のための成果物が、ラウンドを道連れにしてはならない。下の拒否は、取得・ハッシュ・プランが
  // すべて終わった「後」に来る。それが `runCaptureLocal` から漏れる — yargs の handler はそれを
  // catch しない — と、プランもレポートも diff も無いまま非ゼロで終了していた。そのコストが本来
  // 「次ラウンドのアンカー」だけであるはずの検査のせいで。ガード導入前のコードは素の
  // `writeFileSync` で書いており、このような失敗はそもそも起こり得なかった。
  try {
    // noFollow: a planted symlink at this deterministic path would redirect
    // the candidate write onto its target (see cache-commit's note). The
    // directory above it is the entry guard's: a redirected `.qwen/tmp`
    // refused the round before anything was written. That check is at the
    // capture's entry rather than here, so it answers for the committed
    // link this threat model names, not for a directory swapped mid-round
    // by something that already has write access to the tree.
    //
    // 日本語
    // noFollow: この決まったパスに仕込まれたシンボリックリンクは、候補の書き込みをリンク先へ
    // リダイレクトしてしまう（cache-commit の注記参照）。その上のディレクトリは入口ガードの担当:
    // リダイレクトされた `.qwen/tmp` は、何かが書き込まれる前にラウンドを拒否している。その検査は
    // ここではなく取得の入口にあるので、この脅威モデルが想定する「コミットされたリンク」には対応
    // するが、すでにツリーへの書き込み権限を持つ何者かがラウンドの途中でディレクトリを差し替える
    // ケースには対応しない。
    // 【補足】atomicWriteFileSync は一時ファイルに書いてからリネームする原子的書き込み
    // （packages/core/src/utils/atomicFileWrite.ts）。読み手が書きかけのファイルを見ないようにする。
    atomicWriteFileSync(candidatePath, JSON.stringify(written, null, 2), {
      noFollow: true,
    });
    cacheCandidatePath = candidatePath;
    cacheCandidateStateId = written.stateId;
    if (roundModelId === '') {
      writeStderrLine(
        'The runtime published no model identity — the cache candidate ' +
          "carries no certifier, so Step 8 persists this round's findings " +
          'ledger without an anchor and the next round reviews in full. ' +
          'The review itself is unaffected.',
      );
    }
  } catch (err) {
    // Said out loud, and the field stays absent: Step 8 branches on its
    // presence, so a silent drop would send it promoting an earlier
    // round's candidate. The stale file goes too, best-effort, so the
    // stable path holds this round's file or nothing.
    // 日本語: 口に出して伝え、フィールドは無いままにする: Step 8 はその有無で分岐するので、黙って
    // 落とすと以前のラウンドの候補を昇格させてしまう。古いファイルもベストエフォートで消し、
    // 固定パスには今回のラウンドのファイルか「何も無い」かのどちらかだけが残るようにする。
    try {
      rmSync(candidatePath, { force: true });
    } catch {
      // The absent field is the load-bearing half.
      // 日本語: 本当に重要なのは「フィールドが無い」ことの方である（削除失敗は許容する）。
    }
    writeStderrLine(
      `Could not write the cache candidate ` +
        `(${(err as Error).message}); this round's findings ledger will not ` +
        `persist and it cannot anchor the next one, but the review itself ` +
        `is unaffected.`,
    );
  }
  // 【補足】アンカー付き候補を書けず、台帳のみ候補を書いた場合に、その理由を人間向けに出力する。
  if (!candidateWritten && cacheCandidatePath !== undefined) {
    if (!treeHeldStill) {
      writeStderrLine(
        'The working tree changed while the capture was being hashed — the ' +
          'cache candidate carries the findings ledger only, no anchor, so ' +
          'the next round cannot anchor on bytes this round never reviewed. ' +
          'The review itself proceeds on the first capture.',
      );
    } else if (invisible === null || invisible.length > 0) {
      writeStderrLine(invisibleCandidateRefusal(invisible));
    } else {
      writeStderrLine(
        `The cache candidate carries the findings ledger only, no anchor: ` +
          `${vanishedPresent.length} cached path(s) dropped out of this ` +
          `capture while still on disk, so an anchor would record their ` +
          `absence as reviewed state. The review itself proceeds in full.`,
      );
    }
  }

  // Incremental scoping, when the caller brought the previous round's anchor.
  // 日本語: 呼び出し側が前回ラウンドのアンカーを持ってきた場合の、インクリメンタルなスコープ化。
  // 【補足】diffBytes / plan は既定ではフル取得のもの。アンカーが有効なら下でスライス後のものに置き換わる。
  let diffBytes = capture.diff;
  let plan = fullPlan;
  let incremental: IncrementalBlock | undefined;
  /**
   * Machine-readable: this round has nothing to review, and that is a
   * DECIDED outcome rather than a failure.
   *
   * Both stops used to exist only as a stderr sentence the orchestrator
   * matched on, so the parent (`qwen review run`) could not tell them from a
   * round that fell over: it polls for a composed verdict, finds none, and
   * exits 1 with "Review did not complete". A user who committed without
   * fixing a blocker gets that on every later round, over a round whose own
   * output rendered the blocker as still standing.
   *
   * 日本語
   * 機械可読: このラウンドにはレビューするものが無く、それは失敗ではなく「確定した（DECIDED）」
   * 結果である。
   *
   * 以前は両方の停止が、オーケストレーターが照合する標準エラーの一文としてしか存在しなかったため、
   * 親（`qwen review run`）はそれを途中で倒れたラウンドと区別できなかった: 親は合成済み判定を
   * ポーリングし、見つけられず、「Review did not complete」で終了コード 1 になる。ブロッカーを
   * 直さずにコミットしたユーザーは、以降のすべてのラウンドでそれを受け取る — そのラウンド自身の
   * 出力はブロッカーがまだ残っていると表示しているのに。
   * 【補足】reason は 'clean-tree' / 'unchanged-since-last-round' / 'scope-emptied' のいずれか。
   * SKILL.md（レビュースキル）と run.ts がこの値で分岐する。
   */
  let nothingToReview: { reason: string } | undefined;
  // Cached paths this capture dropped while still on disk and diverging
  // from HEAD — see `vanishedStillOnDisk`. Empty when no `--cache` scoped
  // this round. Read by the anchor refusal AND the stop gates below.
  //
  // 日本語
  // 今回の取得から外れたがディスク上にあり HEAD と乖離しているキャッシュ済みパス —
  // `vanishedStillOnDisk` 参照。`--cache` が無いラウンドでは空。アンカー拒否と下の停止ゲートの
  // 両方が読む。
  // 【注意: 実装との差異】このコメントが説明している値（vanishedPresent）は、すでに上の方で
  // 計算済みであり、直下の `if (args.cache !== undefined)` の行には対応する宣言が無い。【推測】
  // 計算位置を前に移した（R23 対応）際にコメントだけ元の位置に残ったもの。
  if (args.cache !== undefined) {
    // A DIRECTORY resolves to this command's own target, because the caller
    // cannot name the file.
    //
    // The cache is `<dir>/<target>.json`, and `target` exists only after the
    // derivation above — the whole point of which is that a hand-applied
    // recipe disagreed with it. Step 1 has to decide whether a cache exists
    // BEFORE running this command, so it was left predicting the name: for
    // `ln -s src srclink` then a review of `srclink/foo.ts`, the typed
    // spelling flattens to `srclink_foo.ts` while this command canonicalises
    // to `src_foo.ts`. The prediction misses, `--cache` is never passed, and
    // the round silently loses both incremental scoping and the findings
    // ledger — in exactly the spelling classes the canonicalisation exists
    // to handle, with no refusal line printed anywhere.
    //
    // Passing the directory ends the guessing: one deriver, and a caller
    // that knows only where caches live. A file path still works unchanged.
    //
    // 日本語
    // ディレクトリは、このコマンド自身のターゲットに解決される。呼び出し側はファイル名を言えないからだ。
    //
    // キャッシュは `<dir>/<target>.json` であり、`target` は上の導出の後にしか存在しない — その導出の
    // 要点は、手作業のレシピがそれと食い違ったことにある。Step 1 はこのコマンドを実行する「前に」
    // キャッシュがあるかを判断しなければならないので、名前を予測するしかなかった: `ln -s src srclink`
    // の後に `srclink/foo.ts` をレビューすると、入力どおりの綴りは `srclink_foo.ts` に平坦化され、
    // このコマンドは `src_foo.ts` に正規化する。予測は外れ、`--cache` は渡されず、ラウンドは
    // インクリメンタルなスコープ化と指摘台帳の両方を黙って失う — まさに正規化が扱うために存在する
    // 綴りの類で、しかもどこにも拒否の行が出力されない。
    //
    // ディレクトリを渡せば推測は終わる: 導出器は 1 つで、呼び出し側はキャッシュの置き場所だけを
    // 知っていればよい。ファイルパスも従来どおり使える。
    const cache = cacheEarly;
    const reason = anchorRefusalReason(
      cache,
      roundModelIdFrom(process.env),
      headSha,
      target,
      sourcePath,
      capture.skipped.length,
      treeHeldStill,
      args.untracked !== false,
      vanishedPresent,
    );
    // A ledger-only cache — promoted from a candidate with no anchor — is
    // unanchored by design, and "missing or unreadable" is a line the skill
    // relays to the user while it reads that very file's findings.
    // 日本語: 台帳のみのキャッシュ — アンカー無しの候補から昇格されたもの — は設計上アンカーを
    // 持たない。「missing or unreadable」はスキルがユーザーにそのまま伝える文言なのに、スキルは
    // まさにそのファイルの指摘を読んでいる、という矛盾になるので文言を差し替える。
    const refusal =
      reason === MISSING_CACHE && isLedgerOnlyCache(cacheEarlyBytes)
        ? 'the cache holds the findings ledger only (its round recorded no ' +
          'anchor)'
        : reason;
    if (refusal !== null) {
      writeStderrLine(
        `Incremental anchor not used — ${refusal}. Running the full local review.`,
      );
    } else {
      // SYMMETRIC difference, via the tested helper: a path the cached round
      // hashed that no longer appears in this capture (an untracked file
      // deleted between rounds) is a change — its importers must re-enter
      // through the widening even though the path itself has no diff
      // section left to review.
      //
      // 日本語
      // テスト済みヘルパーによる「対称差」: キャッシュ済みラウンドがハッシュしたのに今回の取得に
      // 現れないパス（ラウンド間に削除された未追跡ファイル）は変更である — パス自体にはレビューすべき
      // diff セクションが残っていなくても、それを import しているファイルは拡張（widening）によって
      // 再びスコープに入らなければならない。
      // 【補足】`cache!` の `!` は非 null アサーション（non-null assertion）。refusal が null の分岐
      // なので cache は非 null と分かっているが、コンパイラにそれを伝えるために付けている。
      const stateChanged = changedSince(cache!.files, hashes);
      // What actually MOVED, which is not the same list. A path that could
      // not be hashed on either side is in `stateChanged` for ever — that is
      // deliberate, so unreadable state is re-reviewed rather than certified
      // — but keying the "nothing changed" stop on it made that stop
      // unreachable for any change set holding a pending deletion, and told
      // the user "1 changed file(s)" about a byte-identical diff every round.
      // Scope keeps the wider list; the stop and the human-facing count take
      // this one.
      //
      // 日本語
      // 実際に「動いた」もの。これは同じリストではない。どちらの側でもハッシュできなかったパスは
      // 永遠に `stateChanged` に入る — 読めない状態を認証せず再レビューするための意図的な設計 —
      // が、「何も変わっていない」停止をそれに基づかせると、保留中の削除を含む変更集合ではその停止に
      // 到達できなくなり、毎ラウンド、バイト単位で同一の diff について「1 changed file(s)」と
      // ユーザーに伝えていた。スコープは広い方のリストを使い、停止と人間向けの件数はこちらを使う。
      const stateMoved = movedSince(cache!.files, hashes);
      const changedSet = new Set(stateChanged);
      const changed = planPaths.filter((p) => changedSet.has(p));
      // One import hop over the still-clean SOURCE files, read from the LIVE
      // working tree — the same tree the local review runs against.
      // 日本語: まだクリーンなソースファイルに対して import を 1 段だけ辿る。読み取りは「現在の」
      // 作業ツリーから — ローカルレビューが対象にするのと同じツリーである。
      // 【補足】つまり「変更されたファイルを import しているファイル」を相互作用（interaction）ファイル
      // としてスコープに追加する。dependentsOfChanged は ./lib/import-graph.ts にある。
      const candidates = fullPlan.files
        .filter(
          (f) => f.kind === 'source' && !f.binary && !changedSet.has(f.path),
        )
        .map((f) => f.path);
      const readTree = (rel: string): string | null => {
        try {
          return readFileSync(join(capture.repoRoot, rel), 'utf8');
        } catch {
          return null;
        }
      };
      const interaction = dependentsOfChanged(
        changedSet,
        candidates,
        readTree,
        discoverWorkspacePackages(planPaths, readTree),
      );
      // 【補足】keep = 残すパスの集合（変更ファイル＋相互作用ファイル）。フル diff は参照用に
      // diff-full.txt として別に保存し、プランは keep に該当するセクションだけをスライスした diff から作る。
      const keep = new Set([...changed, ...interaction.keys()]);
      const fullDiffPath = tmpFile(target, 'diff-full.txt');
      writeFileSync(fullDiffPath, capture.diff);
      diffBytes = sliceDiffByLines(
        capture.diff,
        fullPlan.files
          // Either SIDE of a rename keeps the section. A rename section is
          // labelled with its NEW path, while `changedSince` reports the
          // deleted SOURCE — its recorded identity is UNHASHABLE, which never
          // equals itself, so the source is in `keep` on every round and the
          // target is in none. Matching `f.path` alone cut the whole section:
          // a zero-byte slice, a plan with no chunks, `deltaFiles` naming a
          // path no section carries, and the branch below still printing
          // "Their sections are in scope". The stop sentence cannot fire
          // either (`stateChanged` is non-empty), and the candidate re-records
          // the same state, so every round repeats it — a review cycle spun
          // over an empty diff with no convergence until HEAD moves.
          //
          // 日本語
          // リネームの「どちらの側」でもセクションを残す。リネームセクションは「新しい」パスで
          // ラベル付けされるが、`changedSince` は削除された「元」を報告する — その記録された識別子は
          // UNHASHABLE で自分自身とも等しくならないので、元は毎ラウンド `keep` に入り、新しい方は
          // どれにも入らない。`f.path` だけで照合するとセクション全体が切り落とされていた:
          // 0 バイトのスライス、チャンクの無いプラン、どのセクションにも無いパスを指す `deltaFiles`、
          // そしてそれでも「Their sections are in scope」と出力する下の分岐。停止の文言も発火できず
          // （`stateChanged` が空でない）、候補は同じ状態を再記録するので、毎ラウンドそれが繰り返される —
          // HEAD が動くまで収束しないまま、空の diff の上でレビューサイクルが空回りする。
          .filter(
            (f) =>
              keep.has(f.path) ||
              (f.renameFrom !== undefined && keep.has(f.renameFrom)),
          )
          .map((f) => ({ startLine: f.diffStart, endLine: f.diffEnd })),
      );
      plan = buildDiffPlan(diffBytes.toString('utf8'));
      // Under `scope`, exactly as the PR flow writes it — see
      // `IncrementalBlock`. Written flat here once, which rendered no
      // incremental frame on any local round while the diff was sliced
      // regardless, so nothing looked wrong.
      // 日本語: PR フローが書くのとまったく同じく `scope` の下に置く — `IncrementalBlock` 参照。
      // 以前ここで一度フラットに書いていたため、diff はスライスされているのにどのローカルラウンドでも
      // インクリメンタルの枠組みが表示されず、それでいて何もおかしく見えなかった。
      // 【補足】removedFromSlice = キャッシュとの差分には出るが、今回のプランのパスには無いもの
      // （削除された、または変更が破棄されたパス）。
      const removedFromSlice = stateChanged.filter(
        (p) => !planPaths.includes(p),
      );
      incremental = {
        scope: {
          anchor: cache!.stateId,
          deltaFiles: changed,
          interaction: [...interaction.entries()].map(
            ([path, importsChanged]) => ({ path, importsChanged }),
          ),
          contextFileCount: candidates.filter((p) => !interaction.has(p))
            .length,
          fullDiffPath,
          // The scope-emptied split key — see IncrementalScope. Computed
          // here, not re-derived by the orchestrator: file PRESENCE cannot
          // answer it (a discarded change leaves the file present with the
          // cited bytes gone), and no other published channel names these
          // paths at all.
          // 日本語: スコープ空になった場合の分割キー — IncrementalScope 参照。オーケストレーターが
          // 再導出するのではなくここで計算する: ファイルの「有無」では答えられず（破棄された変更は、
          // 引用されたバイト列が消えてもファイル自体は残す）、公開されている他のどのチャネルも
          // これらのパスをまったく名指ししないからだ。
          ...(removedFromSlice.length > 0
            ? { supersededPaths: removedFromSlice }
            : {}),
        },
      };
      // Paths that vanished since the cached round have no diff section and
      // no deltaFiles entry — say they existed, or a deletion-only round
      // reads as if nothing drove its scope.
      // 日本語: キャッシュ済みラウンド以降に消えたパスは、diff セクションも deltaFiles のエントリも
      // 持たない — それらが存在したことを言わないと、削除だけのラウンドは、何がスコープを決めたのか
      // 分からないように見える。
      const removedCount = removedFromSlice.length;
      // The stop condition is the SYMMETRIC set: a deleted-since-cache
      // path with no diff section left is still a change, and "no
      // changes" must not be claimed over it.
      // 日本語: 停止条件は「対称差」の集合で判定する: キャッシュ以降に削除され diff セクションが
      // 残っていないパスも変更であり、それについて「変更なし」と主張してはならない。
      // 【補足】以下の if/else if 連鎖は 4 分岐:
      //  (a) 何も変わっていない＆ファイルレビューでない → 可視性・未追跡の条件を満たせば
      //      'unchanged-since-last-round' 停止
      //  (b) 何も変わっていない＆ファイルレビュー → 停止せずファイル全体をレビュー
      //  (c) 動いたものは無いがハッシュ不能パスが残る → 停止せずそれらを再レビュー
      //  (d) それ以外 → インクリメンタルスコープの要約を出力
      if (
        stateMoved.length === 0 &&
        stateChanged.length === 0 &&
        // …and NOT a file review, the exclusion BOTH sibling stops carry: a
        // cached round-2 file review of a tracked-unmodified subject passed
        // every anchor clause and stopped decided here, while the identical
        // tree without a cache routes to the whole-file review SKILL.md
        // owes a file target — the cache-vs-no-cache disagreement the
        // scope-emptied exclusion was added to kill, one stop over (R23).
        // The file shape gets its own sentence below instead of falling
        // into the unhashable-paths diagnosis beside it.
        //
        // 日本語
        // …そしてファイルレビューで「ない」こと。兄弟の 2 つの停止がどちらも持つ除外である:
        // 追跡中で未変更の対象に対する、キャッシュ付きの 2 ラウンド目のファイルレビューは、アンカーの
        // すべての条件を通過してここで確定停止していたが、キャッシュ無しの同一ツリーは、SKILL.md が
        // ファイルターゲットに課すファイル全体レビューへ進む — スコープ空停止の除外が消すために
        // 追加された「キャッシュあり/なしの食い違い」が、隣の停止で起きていた（R23）。ファイルの形は
        // 隣のハッシュ不能パスの診断に落とすのではなく、下で専用の文言を持つ。
        args.file === undefined
      ) {
        const invisible = invisibleTracked();
        if (invisible !== null && invisible.length === 0) {
          if (args.untracked !== false) {
            nothingToReview = { reason: 'unchanged-since-last-round' };
            writeStderrLine(
              `No changes since the last local review round (same model, ` +
                `same HEAD, same content) — nothing to re-review.`,
            );
          } else {
            // …but "same content" was only proven over tracked paths: the
            // gate admits no narrower round than the cache, so the cached
            // round ran `--no-untracked` too — neither enumerated untracked
            // files, and a brand-new one is invisible to both. The same
            // exclusion the clean-tree stop carries, out loud.
            // 日本語: …ただし「同じ内容」が証明されたのは追跡パスについてだけ: ゲートはキャッシュより
            // 狭いラウンドを受け入れないので、キャッシュ済みラウンドも `--no-untracked` で実行されて
            // いた — どちらも未追跡ファイルを列挙しておらず、まったく新しいファイルは両方から見えない。
            // クリーンツリー停止が持つのと同じ除外を、口に出して伝える。
            writeStderrLine(untrackedStopRefusal());
          }
        } else {
          // …but "unchanged" was only proven over what `git diff` can see:
          // a marked path's edit leaves every comparison above standing
          // still. The same uncertainty that refuses an anchor withholds a
          // stop — the round decides nothing and says why.
          // 日本語: …ただし「変更なし」が証明されたのは `git diff` に見える範囲だけ: ビット付きパスの
          // 編集は、上のどの比較も静止させたままにする。アンカーを拒否するのと同じ不確かさが停止を
          // 差し控えさせる — ラウンドは何も確定させず、その理由を述べる。
          writeStderrLine(invisibleStopRefusal(invisible));
        }
      } else if (
        stateMoved.length === 0 &&
        stateChanged.length === 0 &&
        args.file !== undefined
      ) {
        // The excluded file shape, said honestly: nothing changed since the
        // cached round, and a file target takes the whole-file review
        // instead of a decided stop — cache and no-cache agree.
        // 日本語: 除外されたファイルの形を正直に伝える: キャッシュ済みラウンド以降何も変わっていないが、
        // ファイルターゲットは確定停止ではなくファイル全体のレビューを行う — キャッシュあり/なしで
        // 結果が一致する。
        writeStderrLine(
          `No content changes since the last local review round for this ` +
            `file target — a file review never stops decided here; the ` +
            `whole-file review reads the current state.`,
        );
      } else if (stateMoved.length === 0) {
        // Nothing MOVED, but the scope is not empty: a path unhashable
        // on both sides stays in it, because "could not capture it
        // twice" is not "unchanged". Saying "nothing to re-review"
        // here would be false twice over — the plan carries chunks,
        // and SKILL.md stops the orchestrator on that exact sentence,
        // so it would stop over live scope.
        // 日本語: 何も「動いて」いないが、スコープは空ではない: 両側でハッシュできないパスは
        // スコープに残る。「2 回とも取得できなかった」は「変更なし」ではないからだ。ここで
        // 「nothing to re-review」と言うと二重に誤りになる — プランはチャンクを持っており、SKILL.md は
        // まさにその文言でオーケストレーターを止めるので、生きているスコープの上で停止してしまう。
        writeStderrLine(
          `No content changes since the last local review round, but ` +
            `${stateChanged.length} path(s) could not be hashed on either ` +
            `side (a pending deletion, or a name this layer cannot read) ` +
            `— they are re-reviewed every round and never certified. ` +
            `Their sections are in scope.`,
        );
      } else {
        // 【補足】通常のインクリメンタルケース。変更ファイル数・相互作用ファイル数・読めないパス数・
        // 消えたパス数・スコープ外のクリーンファイル数を 1 行にまとめて出す。`scope!` は非 null アサーション。
        writeStderrLine(
          `Incremental scope since state ${display(
            cache!.stateId.slice(0, 12),
          )}: ` +
            `${changed.length} changed file(s), ${interaction.size} ` +
            `interaction file(s) (one import hop), ` +
            (stateChanged.length > stateMoved.length
              ? `${stateChanged.length - stateMoved.length} unreadable ` +
                `path(s) re-reviewed every round (never certified), `
              : '') +
            (removedCount > 0
              ? `${removedCount} cached path(s) whose recorded change is ` +
                `gone from this capture (deleted, or discarded — named in ` +
                `the plan's supersededPaths), `
              : '') +
            `${incremental.scope!.contextFileCount} clean file(s) left out of ` +
            `scope.`,
        );
      }
    }
  }

  // Decided BEFORE the report is written, because the branch that prints the
  // clean-tree warning runs after it. Only the genuinely clean shape counts:
  // a capture that SKIPPED files reviewed nothing AND could not read what it
  // skipped, so that round owes a "Not reviewed" section and must never read
  // as complete.
  //
  // 日本語
  // レポートを書く「前に」決める。クリーンツリーの警告を出す分岐はその後で実行されるからだ。
  // 本当にクリーンな形だけを数える: ファイルを SKIPPED した取得は、何もレビューしておらず、かつ
  // スキップしたものを読めなかったので、そのラウンドは「Not reviewed」節を書く義務があり、
  // 完了扱いになってはならない。
  // 【補足】ここは 1 つ目の確定停止「clean-tree」（作業ツリーに変更が何も無い）の判定。
  // 条件の各行（`// …and NOT ...`）が、それぞれ停止を差し控えるべきケースを 1 つずつ除外している。
  if (
    plan.diffLines === 0 &&
    !incremental &&
    capture.skipped.length === 0 &&
    // …and NOT a file review. A tracked, unmodified file has an empty diff
    // and is not a decided round: SKILL.md's no-diff branch owes it a
    // whole-file review ("read the file and review its current state"). Left
    // in, this turned that case from "Review did not complete" — which it was
    // before the stop existed — into a PASSING gate over a file nobody read.
    // 日本語: …そしてファイルレビューで「ない」こと。追跡中で未変更のファイルは diff が空だが、
    // 確定したラウンドではない: SKILL.md の no-diff 分岐はそれにファイル全体のレビュー（「ファイルを
    // 読み、現在の状態をレビューせよ」）を課している。これを残すと、そのケースが「Review did not
    // complete」— 停止が導入される前はそうだった — から、誰も読んでいないファイルに対する「合格」
    // ゲートに変わってしまっていた。
    args.file === undefined &&
    // …and the guard has to agree. `treeHeldStill` false means a write landed
    // inside the capture window — the exact race the three-pass sampling
    // exists to catch — so capture 0's empty diff describes a tree that no
    // longer exists. Without this the round printed both "the working tree
    // changed while the capture was being hashed" AND "the working tree is
    // clean", stopped on the second, and recorded the just-written change as
    // reviewed-and-clean. Same discipline as the skipped-content gate beside
    // it: a stop is a DECIDED outcome, and neither unread nor moved content
    // can be decided.
    // 日本語: …そしてガードも同意していること。`treeHeldStill` が false なら、取得の窓の中に書き込みが
    // 入った — 3 回サンプリングが捕まえるために存在する競合そのもの — ので、取得 0 の空 diff は
    // もう存在しないツリーを記述している。これが無いと、ラウンドは「ハッシュ中に作業ツリーが変わった」
    // と「作業ツリーはクリーン」の両方を出力し、後者で停止し、書き込まれたばかりの変更をレビュー済み
    // かつクリーンとして記録していた。隣のスキップ内容ゲートと同じ規律: 停止は確定した結果であり、
    // 読まれていない内容も動いた内容も確定できない。
    treeHeldStill &&
    // …and the anchor refusal did not just prove a path diverges while
    // INVISIBLE to the capture — an `--assume-unchanged` edit is the live
    // case: `git diff HEAD` honours the bit, so an empty diff proves
    // nothing about that path, and the blocker date below reads hidden
    // edits through it. The same uncertainty that refused the anchor
    // withholds the stop, or the round decides clean over bytes no round
    // ever read.
    // 日本語: …そしてアンカー拒否が、取得から「見えない」まま乖離しているパスの存在を証明した直後で
    // ないこと — `--assume-unchanged` 編集が現実の例: `git diff HEAD` はそのビットを尊重するので、
    // 空の diff はそのパスについて何も証明しない。アンカーを拒否したのと同じ不確かさが停止を
    // 差し控えさせる。さもないと、どのラウンドも読んでいないバイト列についてクリーンと判定してしまう。
    // 【注意: 実装との差異】原文の「the blocker date below reads hidden edits through it」は
    // 文意が取りにくい（【推測】"the blocker data" 等の誤記）。下に「blocker date」に該当する処理は無い。
    vanishedPresent.length === 0 &&
    // …and nothing tracked is INVISIBLE to the diff the cleanness claim is
    // about: a path carrying an assume-unchanged/skip-worktree bit hides
    // any edit from the empty diff this stop certifies, so "nothing staged,
    // nothing unstaged, nothing untracked" proves nothing while one is
    // set. The bits are enumerated, not the edits — one ANYWHERE withholds
    // the stop, because the capture cannot tell which marked path diverges.
    // 日本語: …そして、クリーンという主張の対象である diff から「見えない」追跡パスが 1 つも無いこと:
    // assume-unchanged/skip-worktree ビットの付いたパスは、この停止が認証する空 diff からあらゆる編集を
    // 隠すので、1 つでもあれば「ステージ済み・未ステージ・未追跡のどれも無い」は何も証明しない。
    // 列挙するのは編集ではなくビットである — どこか 1 つにでもあれば停止を差し控える。取得には、
    // ビット付きのどのパスが乖離しているかを見分けられないからだ。
    invisibleCertified()
  ) {
    if (args.untracked !== false) {
      nothingToReview = { reason: 'clean-tree' };
    } else {
      // The stop's claim is "nothing staged, nothing unstaged, nothing
      // untracked", and under `--no-untracked` the third clause was never
      // checked: the untracked enumeration does not run and records no
      // `skipped` entries, so a tracked-clean tree with pending untracked
      // work passed every conjunct above. SKILL.md's own recovery from an
      // oversized-untracked skip is "re-run with `--no-untracked`", which
      // lands exactly here — deciding clean over the very content the first
      // run could not read. The ANCHOR gate has carried this exclusion
      // since the candidate recorded `untracked`; the stop follows it, out
      // loud like every other withheld stop.
      //
      // 日本語
      // この停止の主張は「ステージ済み・未ステージ・未追跡のどれも無い」だが、`--no-untracked` の下では
      // 3 つ目は一度も確認されていない: 未追跡の列挙は実行されず `skipped` エントリも記録されないので、
      // 追跡側がクリーンで未追跡の作業が残っているツリーが、上のすべての条件を通過してしまう。
      // SKILL.md 自身の「大きすぎる未追跡ファイルのスキップ」からの回復手順は「`--no-untracked` で
      // 再実行せよ」であり、それはまさにここに着地する — 最初の実行が読めなかった内容そのものについて
      // クリーンと判定してしまう。アンカーゲートは候補が `untracked` を記録するようになって以来この
      // 除外を持っており、停止もそれに従う。他の差し控えた停止と同じく、口に出して伝える。
      writeStderrLine(
        'The tracked tree is clean, but untracked files were not ' +
          'enumerated (--no-untracked), so this is NOT a decided clean ' +
          'tree: report the untracked scope under "Not reviewed" and end ' +
          'the round without a clean verdict.',
      );
    }
  }

  // …and the third decided shape, which the two above miss because both are
  // gated on `!incremental`. A cached path that VANISHED (deleted, or the
  // change discarded with `git checkout --`) is a change by design, so
  // `stateChanged` is non-empty and the unchanged-since stop cannot fire —
  // but it carries no section, the widening pulls nothing in, and the slice
  // keeps zero. The plan then had `chunks: []` with an `incremental` block
  // and no field at all: neither SKILL stop fired, `agent-prompt --roster`
  // threw "the plan has no `chunks[]`" on the first diff-reading role, and
  // the parent reported "Review did not complete" over a decided round.
  //
  // 日本語
  // …そして 3 つ目の確定形（scope-emptied）。上の 2 つはどちらも `!incremental` を条件にしているので
  // これを取りこぼす。「消えた」キャッシュ済みパス（削除された、または `git checkout --` で変更が
  // 破棄された）は設計上変更なので、`stateChanged` は空でなく「前回から変更なし」停止は発火できない —
  // しかしそれはセクションを持たず、拡張は何も引き込まず、スライスは 0 個を残す。その結果プランは
  // `incremental` ブロック付きで `chunks: []`、停止フィールドは何も無い状態になっていた: SKILL の
  // どちらの停止も発火せず、`agent-prompt --roster` は最初の diff を読む役割で「the plan has no
  // `chunks[]`」を投げ、親は確定したラウンドについて「Review did not complete」と報告していた。
  if (
    // …and only when no MORE SPECIFIC stop already fired. The
    // unchanged-since-last-round round also keeps zero sections, and it has a
    // reason of its own that SKILL.md branches on separately; overwriting it
    // here sent that round down the wrong branch.
    // 日本語: …そして「より具体的な」停止がまだ発火していない場合に限る。unchanged-since-last-round の
    // ラウンドもセクションを 0 個しか残さないが、SKILL.md が別途分岐する独自の理由を持っている。
    // ここでそれを上書きすると、そのラウンドを誤った分岐に送っていた。
    nothingToReview === undefined &&
    incremental !== undefined &&
    plan.chunks.length === 0 &&
    capture.skipped.length === 0 &&
    treeHeldStill &&
    // …and NOT a file review, the same exclusion both sibling stops carry.
    // A file review whose anchored change was discarded has nothing in the
    // slice, but SKILL.md owes it a whole-file review exactly as it does for
    // the no-cache case — and without this the two disagreed on identical
    // trees: with a cache the round completed decided, without one it routed
    // to the whole-file review.
    // 日本語: …そしてファイルレビューで「ない」こと。兄弟の 2 つの停止が持つのと同じ除外。アンカー
    // された変更が破棄されたファイルレビューはスライスに何も無いが、SKILL.md はキャッシュ無しの場合と
    // まったく同じくファイル全体のレビューを課す — これが無いと、同一ツリーで両者が食い違っていた:
    // キャッシュありならラウンドは確定して完了し、無ければファイル全体のレビューへ進んだ。
    args.file === undefined
  ) {
    // …and the visibility bits are clean, the same gate both sibling stops
    // carry: the empty slice proves only what `git diff` can see. Withheld,
    // the refusal is said out loud like the unchanged stop's own.
    // 日本語: …そして可視性ビットがクリーンであること。兄弟の 2 つの停止と同じゲート: 空のスライスが
    // 証明するのは `git diff` に見えるものだけ。差し控える場合は、unchanged 停止と同じく拒否を口に出す。
    const invisible = invisibleTracked();
    if (invisible !== null && invisible.length === 0) {
      if (args.untracked !== false) {
        nothingToReview = { reason: 'scope-emptied' };
      } else {
        // The emptied scope proves only the TRACKED content returned to the
        // cached state — neither round enumerated untracked files (the gate
        // admits no narrower round than the cache). The same exclusion both
        // sibling stops carry, out loud.
        // 日本語: 空になったスコープが証明するのは、「追跡」内容がキャッシュ時の状態に戻ったことだけ —
        // どちらのラウンドも未追跡ファイルを列挙していない（ゲートはキャッシュより狭いラウンドを
        // 受け入れない）。兄弟の 2 つの停止が持つのと同じ除外を、口に出して伝える。
        writeStderrLine(untrackedStopRefusal());
      }
    } else {
      writeStderrLine(invisibleStopRefusal(invisible));
    }
  }

  // Published at a name the PARENT can predict, beside the plan rather than
  // inside it. `qwen review run` has to find this without knowing `--out`:
  // that path is the orchestrator's to choose (SKILL.md says so, and it must,
  // because the CLI-derived `<target>` token does not exist yet at Step 1),
  // so a parent polling `qwen-review-<target>-plan.json` found nothing for
  // every file review and reported "Review did not complete" over a decided
  // round. This name is derived from the same `target` the parent derives.
  // ONE resolved value for every consumer: the stop DECISION above read the
  // `--cache`-resolved ledger (`cachePathEarly` — a file-form `--cache` is
  // returned unchanged, directory form resolves the canonical basename), so
  // the stamp below and the plan's published `cachePath` must name that
  // same file. Stamping the canonical `.qwen/review-cache/…` path while the
  // decision consulted a caller-named file had the fence faithfully verify
  // a baseline the stop never saw — an ENOENT hash over a nonexistent
  // canonical file, an empty grant baseline, and an exit 0 over the open
  // Critical the stop had just consumed.
  //
  // 日本語
  // 親が予測できる名前で、プランの「中」ではなくプランの「隣」に公開する。`qwen review run` は
  // `--out` を知らずにこれを見つけなければならない: そのパスはオーケストレーターが選ぶもの
  // （SKILL.md がそう言っており、そうでなければならない。CLI が導出する `<target>` トークンは
  // Step 1 の時点ではまだ存在しないからだ）なので、`qwen-review-<target>-plan.json` をポーリングする
  // 親は、ファイルレビューでは毎回何も見つけられず、確定したラウンドについて「Review did not
  // complete」と報告していた。この名前は、親が導出するのと同じ `target` から導出される。
  // すべての利用者に対して「1 つの」解決済みの値を使う: 上の停止判定は `--cache` で解決された台帳
  // （`cachePathEarly` — ファイル形式の `--cache` はそのまま返され、ディレクトリ形式は正規のベース名に
  // 解決される）を読んだので、下のスタンプとプランが公開する `cachePath` も同じファイルを指さなければ
  // ならない。判定が呼び出し側指定のファイルを参照したのに正規の `.qwen/review-cache/…` パスで
  // スタンプしていた頃は、フェンスが、停止が一度も見ていない基準を忠実に検証していた — 存在しない
  // 正規ファイルに対する ENOENT のハッシュ、空の許可基準、そして停止が消費したばかりの未解決
  // Critical の上での終了コード 0。
  // 【補足】`a ?? b` は a が null/undefined のときだけ b を使う（Null 合体演算子）。
  // 【注意: 実装との差異】コメント冒頭の「Published at a name the PARENT can predict」は、直後の
  // cachePath ではなく、下の `tmpFile(target, 'stop.json')`（停止サイドカー）の説明と読める。
  const cachePath = cachePathEarly ?? cachePathFor(target, sourcePath);
  if (nothingToReview) {
    // The baseline's content bound into the stamp: the compose grant
    // re-hashes the cache the plan names and refuses on any departure, so
    // a ledger edited between capture and compose fails closed like a
    // foreign stamp. Null is a stampable value — no cache existed at this
    // stop, so no findings were seen, and the fence fails closed on a file
    // appearing since. The hash is of the DECISION-time bytes when a
    // `--cache` scoped this round — stamp and decision are projections of
    // the one read above, so an edit landing in the decision→stamp window
    // cannot be baked into the stamp. Only the no-`--cache` canonical
    // path still reads the disk here: that decision consulted no ledger,
    // so there is no decision-time buffer to prefer.
    //
    // 日本語
    // 基準（baseline）の内容をスタンプに結び付ける: compose の許可（grant）はプランが指すキャッシュを
    // 再ハッシュし、少しでも違えば拒否するので、取得と compose の間に編集された台帳は、他所のスタンプと
    // 同様に fail closed する。null もスタンプ可能な値である — この停止時点でキャッシュが無かった、
    // つまり指摘は 1 つも見ていないということで、その後ファイルが現れればフェンスは fail closed する。
    // `--cache` がこのラウンドを絞り込んだ場合、ハッシュは「判定時」のバイト列に対するもの — スタンプと
    // 判定は上の 1 回の読み取りの射影なので、判定→スタンプの窓に入った編集はスタンプに焼き込まれない。
    // ここでまだディスクを読むのは `--cache` 無しの正規パスの場合だけ: その判定は台帳を参照して
    // いないので、優先すべき判定時のバッファが無い。
    let findingsHash: string | null = null;
    if (cachePathEarly !== null) {
      findingsHash =
        cacheEarlyBytes === null
          ? null
          : createHash('sha256').update(cacheEarlyBytes).digest('hex');
    } else {
      try {
        findingsHash = createHash('sha256')
          .update(readFileSync(cachePath))
          .digest('hex');
      } catch {
        // No cache file at this stop.
        // 日本語: この停止時点でキャッシュファイルは無い（findingsHash は null のまま）。
      }
    }
    // 【補足】stop.json（停止サイドカー）を書く。親の `qwen review run` と compose 処理が読み、
    // 「確定した停止」かどうかと、その整合性（キャッシュパス・ハッシュ・runId）を検証する。
    writeFileSync(
      tmpFile(target, 'stop.json'),
      `${JSON.stringify(
        {
          ...nothingToReview,
          // The parent's stamp, echoed back. This file decides `completed`,
          // while its NAME is the flattened target token — not injective, so
          // a concurrent review whose path flattens alike writes the same
          // path and would decide the other run's completion. Absent when the
          // capture was not launched by `qwen review run`, which is exactly
          // when no parent is reading.
          // 日本語: 親のスタンプをそのまま返す。このファイルが `completed`（完了）を決めるが、その「名前」は
          // 平坦化されたターゲットトークンで単射ではないので、パスが同じように平坦化される並行レビューが
          // 同じパスに書き込み、もう一方の実行の完了を決めてしまいうる。`qwen review run` から起動された
          // 取得でなければ存在しない — それはまさに、読む親がいない場合である。
          ...(process.env['QWEN_REVIEW_RUN_ID']
            ? { runId: process.env['QWEN_REVIEW_RUN_ID'] }
            : {}),
          // The compose fence's binding fields: the cache the grant must
          // read, and the hash its content must still carry.
          // 日本語: compose のフェンスが紐付けに使うフィールド: 許可が読むべきキャッシュと、その内容が
          // まだ持っていなければならないハッシュ。
          cachePath,
          findingsHash,
          // The scope-emptied split, capture-certified: the `superseded`
          // deduction's input must be THIS list, and the plan it also
          // rides in is model-editable after this write — a split edited
          // between capture and compose could blanket-supersede a live
          // blocker past a fence that binds only reason/cache/hash.
          // Stamped in the interactive (no-run-id) shape too.
          // 日本語: スコープ空の分割を、取得が認証したものとして載せる: `superseded`（置き換え済み）の
          // 推論の入力は「この」リストでなければならず、それも載っているプランはこの書き込みの後で
          // モデルが編集できる — 取得と compose の間に編集された分割は、reason/cache/hash しか紐付けない
          // フェンスをすり抜けて、生きているブロッカーを一括で superseded 扱いにしかねない。
          // 対話形式（run-id 無し）でもスタンプする。
          ...(nothingToReview.reason === 'scope-emptied'
            ? { supersededPaths: incremental?.scope?.supersededPaths ?? [] }
            : {}),
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
  } else {
    // This capture proves the tree MOVED past whatever an earlier stop
    // certified, so an earlier round's sidecar at this stable name is now
    // a stale stamp: left in place, it stays fence-valid (same reason,
    // same cache path, same hash if the ledger did not change) and a
    // later hand-written stop plan could ride it. Absent IS the truthful
    // state — this round decided no stop.
    // 日本語: この取得は、以前の停止が認証したものよりツリーが先に「動いた」ことを証明しているので、
    // この固定名にある以前のラウンドのサイドカーは今や古いスタンプである: 残しておくとフェンス上は
    // 有効なまま（同じ理由、同じキャッシュパス、台帳が変わっていなければ同じハッシュ）で、後で手書き
    // された停止プランがそれに便乗できてしまう。「無い」ことこそが真実の状態 — このラウンドは停止を
    // 確定していない。
    try {
      unlinkSync(tmpFile(target, 'stop.json'));
    } catch {
      // nothing to remove
      // 日本語: 削除するものは無い（ファイルが元々無い）。
    }
  }

  const diffPath = tmpFile(target, 'diff.txt');
  // Write the bytes, not the string: a re-encode would rewrite the content of
  // every hunk touching a file git handed us in a non-UTF-8 encoding.
  // 日本語: 文字列ではなくバイト列を書く: 再エンコードすると、git が UTF-8 以外のエンコーディングで
  // 渡してきたファイルに触れるすべての hunk の内容を書き換えてしまう。
  writeFileSync(diffPath, diffBytes);

  // Not on a plain local ledger-only round with no chunks: SKILL.md's
  // 0-chunk WARNING shapes end without a verdict, and published, the path
  // would let an orchestrator that still ran Step 8 overwrite the previous
  // round's open Criticals with an empty ledger — the loss #12657 fixes,
  // reversed. A FILE review is exempt: an unmodified tracked file has no
  // chunks on EVERY round and still gets a whole-file review with a verdict,
  // and the visibility oracle is repo-wide, so a bit on any other path
  // makes its round ledger-only.
  //
  // 日本語
  // チャンクの無い、素のローカル台帳のみラウンドでは公開しない: SKILL.md のチャンク 0 の WARNING 形は
  // 判定なしで終わり、公開されたパスがあると、それでも Step 8 を実行したオーケストレーターが、前回
  // ラウンドの未解決 Critical を空の台帳で上書きしてしまえる — #12657 が直した損失の逆向き版である。
  // ファイルレビューは除外: 未変更の追跡ファイルは毎ラウンドチャンクを持たないが、それでも判定付きの
  // ファイル全体レビューを受ける。しかも可視性オラクルはリポジトリ全体が対象なので、他のどこかの
  // パスにビットがあるだけでそのラウンドは台帳のみになる。
  const publishCandidate =
    cacheCandidatePath !== undefined &&
    (candidateWritten || plan.chunks.length > 0 || args.file !== undefined);
  if (cacheCandidatePath !== undefined && !publishCandidate) {
    // Compare-and-remove: this runs after the scoping and stop work, and a
    // concurrent same-target round may have written — and published — its
    // own candidate at the stable path since ours. Only our own file goes.
    // 日本語: 比較してから削除（compare-and-remove）: これはスコープ化と停止処理の後に実行されるので、
    // 同じターゲットの並行ラウンドが、こちらの後に固定パスへ自分の候補を書き込み — 公開まで — して
    // いるかもしれない。消すのは自分のファイルだけ（stateId で判別）。
    try {
      const onDisk = JSON.parse(
        readFileSync(cacheCandidatePath, 'utf8'),
      ) as Record<string, unknown>;
      if (onDisk['stateId'] === cacheCandidateStateId) {
        rmSync(cacheCandidatePath, { force: true });
      }
    } catch {
      // The absent field is the load-bearing half.
      // 日本語: 本当に重要なのは「プランにフィールドが無い」ことの方である。
    }
    writeStderrLine(
      'No chunks to review — the ledger-only cache candidate is not ' +
        'published: this round ends without a verdict and owes no cache ' +
        'write.',
    );
  }

  // 【補足】captureDeadline はレビュー全体の制限時間（wall clock）を、--deadline・環境変数・プラン規模から
  // 決める（./lib/deadline.ts）。以下でプランレポート（CaptureLocalResult）を組み立てる。
  const wall = captureDeadline(process.env, args.deadline, plan);
  const result: CaptureLocalResult = {
    // The token the CLI derived, so nothing downstream has to re-derive it.
    // `qwen review run` pins the artifact name it waits for from the same
    // canonicalisation; an orchestrator that recomputes the stem by hand gets
    // a different answer wherever a symlink sits below the repo root, and
    // every artifact it names then misses the poll.
    // 日本語: CLI が導出したトークン。下流の誰も再導出しなくて済むようにする。`qwen review run` は
    // 待ち受ける成果物名を同じ正規化で固定している。語幹を手で再計算するオーケストレーターは、
    // リポジトリルート配下にシンボリックリンクがあると別の答えを得て、それが命名する成果物はすべて
    // ポーリングに引っかからなくなる。
    target,
    diffPath,
    diffPathAbsolute: resolve(diffPath),
    // No ref to `git show` a pre-change file out of, so per-file line counts and
    // heaviness are unavailable — same as `plan-diff`. Chunk coverage, which is
    // what the topology needs, is not.
    // 日本語: 変更前のファイルを `git show` で取り出せる ref が無いので、ファイルごとの行数や重さ
    // （heaviness）は得られない — `plan-diff` と同じ。トポロジー（エージェント構成）に必要な
    // チャンクのカバレッジは得られる。
    // 【補足】`...obj` はオブジェクトのスプレッド。buildPlanReport の戻り値の全プロパティをここに展開する。
    ...buildPlanReport(
      plan,
      null,
      {
        operatorRoundCap: operatorReviewSettings().reverseAuditRounds,
        hasDeadline: wall.explicit,
      },
      diffBytes.toString('utf8'),
    ),
    ...wall.fields,
    untrackedFiles: capture.untracked,
    skippedFiles: capture.skipped,
    ...(incremental ? { incremental } : {}),
    ...(nothingToReview ? { nothingToReview } : {}),
    // Where this target's cache lives, resolved by the deriver rather than
    // predicted by the reader. Every ledger read and the Step 8 write name
    // `<target>.json`, and `target` does not exist until this command derives
    // it — `safeTarget` is not hand-reproducible in the cases that matter
    // (past 64 characters it suffixes a digest, and symlink canonicalisation
    // diverges from any hand recipe). A round-2 medium review of
    // `srclink/foo.ts` predicted `srclink_foo.ts.json`, found nothing, and
    // ruled on zero ledger entries over a Critical that still stood.
    // 日本語: このターゲットのキャッシュの場所。読み手が予測するのではなく、導出器が解決したもの。
    // 台帳の読み取りも Step 8 の書き込みも `<target>.json` を指すが、`target` はこのコマンドが導出する
    // までは存在しない — `safeTarget` は重要なケースで手作業では再現できない（64 文字を超えると
    // ダイジェストを付け足し、シンボリックリンクの正規化はどんな手作業のレシピとも食い違う）。
    // `srclink/foo.ts` の 2 ラウンド目の medium レビューは `srclink_foo.ts.json` を予測して何も
    // 見つけられず、まだ残っている Critical があるのに台帳エントリ 0 件として判定した。
    cachePath,
    ...(publishCandidate ? { cacheCandidatePath, cacheCandidateStateId } : {}),
    ...planEffortField(args.effort),
  };

  // 【補足】ここから下は、プラン書き出し後の人間/オーケストレーター向けの補足メッセージ（標準エラー）。
  writeFileSync(out, stringifyPlanReport(result), 'utf8');
  writeStdoutLine(`Wrote diff to ${diffPath} and plan to ${out}`);

  if (capture.unbornHead) {
    writeStderrLine(
      'Note: this repo has no commits yet — diffing against the empty tree, ' +
        'so every file reads as new.',
    );
  }
  if (capture.untracked.length > 0) {
    writeStderrLine(
      `Included ${capture.untracked.length} untracked file(s) that no ` +
        `\`git diff\` would show: ${capture.untracked.map(display).join(', ')}`,
    );
  }
  for (const s of capture.skipped) {
    // The reason needs escaping too, and for the same reason the path did: it is
    // built from `Error.message`, and a filesystem or git error quotes the
    // filename back at you (`ENOENT: ... stat '<name>'`). Escaping the path and
    // then printing the error that contains it is a lock on the front door.
    // 日本語: 理由もエスケープが必要で、その理由はパスと同じ: 理由は `Error.message` から作られ、
    // ファイルシステムや git のエラーはファイル名をそのまま引用して返す（`ENOENT: ... stat '<name>'`）。
    // パスだけをエスケープしてそれを含むエラーを生で出力するのは、正面玄関にだけ鍵を掛けるようなもの。
    writeStderrLine(
      `WARNING: untracked file ${display(s.path)} was NOT reviewed — ` +
        `${display(s.reason)}. List it under "Not reviewed" in the review output.`,
    );
  }
  if (plan.diffLines === 0 && !incremental) {
    // "Nothing to review" and "nothing was reviewable" are different sentences,
    // and only one of them is a clean tree. An oversized blob or an embedded repo
    // as the *only* change lands here with an empty diff and a non-empty skip
    // list, and calling that clean would hand the review a green verdict over
    // work it explicitly could not read — the whole failure this command exists
    // to end, arriving through the front door.
    //
    // The incremental no-changes case is deliberately NOT this branch: its 0
    // chunks mean "identical to the state the last round reviewed", which the
    // scoping block already said in its own words — "the working tree is
    // clean" would be false, and false in the direction that certifies.
    //
    // 日本語
    // 「レビューするものが無い」と「レビュー可能なものが無かった」は別の文であり、クリーンツリーなのは
    // 片方だけである。大きすぎる blob や埋め込みリポジトリが「唯一の」変更だと、空の diff と空でない
    // スキップリストでここに来る。それをクリーンと呼ぶと、明示的に読めなかった作業についてレビューに
    // 合格判定を渡すことになる — このコマンドが終わらせるために存在する失敗そのものが、正面玄関から
    // やって来ることになる。
    //
    // インクリメンタルの「変更なし」ケースは意図的にこの分岐に「入れない」: そのチャンク 0 は
    // 「前回ラウンドがレビューした状態と同一」を意味し、それはスコープ化ブロックがすでに自分の言葉で
    // 伝えている — 「作業ツリーはクリーン」は誤りであり、しかも認証する方向の誤りになる。
    // 【補足】以下のネストした三項演算子は、チャンク 0 の理由ごとに出力する文言を選ぶ:
    //  スキップあり → ファイルレビュー → 本当にクリーン（未追跡の列挙有無で 2 通り）→
    //  外れたパスあり → ツリーが動いた → 可視性ビットあり/列挙失敗。
    writeStderrLine(
      capture.skipped.length > 0
        ? `WARNING: 0 chunks — nothing reviewable was captured, but ` +
            `${capture.skipped.length} untracked file(s) were SKIPPED (above). ` +
            `This is not a clean tree: report them under "Not reviewed" and do ` +
            `not certify the working tree as reviewed.`
        : file !== undefined
          ? // The same exclusion the field gate above applies: an empty diff
            // is not a decided round for a FILE target. The capture was
            // pathspec-scoped, so 0 chunks says nothing about the tree — and
            // SKILL's no-diff branch owes a whole-file review for exactly
            // this shape. The field channel got the exclusion; this prose
            // channel — which the orchestrator also reads — did not, and a
            // round that stopped on it left the user-named file unread.
            // 日本語: 上のフィールドゲートと同じ除外: 空の diff はファイルターゲットにとって確定した
            // ラウンドではない。取得はパス指定（pathspec）で絞られていたので、チャンク 0 はツリーに
            // ついて何も言わない — そして SKILL の no-diff 分岐は、まさにこの形にファイル全体の
            // レビューを課す。フィールドのチャネルには除外が入ったが、この文章のチャネル —
            // オーケストレーターはこちらも読む — には入っておらず、それで停止したラウンドは
            // ユーザーが指定したファイルを読まずに終わっていた。
            '0 chunks — no diff was captured for the file the review named. ' +
            'This is NOT a decided stop: the no-diff branch owes it a ' +
            'whole-file review — read the file and review its current ' +
            'state; do not report nothing-to-review.'
          : treeHeldStill &&
              vanishedPresent.length === 0 &&
              invisibleCertified()
            ? // The prose channel carries the field gate's untracked
              // exclusion too — the orchestrator reads BOTH, and a prose
              // "clean" beside a withheld field re-opens the contradiction
              // the moved-tree branch below closed.
              // 日本語: 文章のチャネルにもフィールドゲートの未追跡除外を反映する — オーケストレーターは
              // 両方を読み、差し控えたフィールドの隣で文章が「クリーン」と言うと、下の「ツリーが動いた」
              // 分岐が閉じた矛盾を再び開いてしまう。
              args.untracked !== false
              ? 'WARNING: the working tree is clean — 0 chunks. There is nothing ' +
                'to review; do not run the review agents.'
              : '0 chunks — the tracked tree is clean, but untracked files ' +
                'were not enumerated (--no-untracked). This is NOT a decided ' +
                'clean tree: report the untracked scope under "Not ' +
                'reviewed" and end the round without a clean verdict.'
            : vanishedPresent.length > 0
              ? // …and NOT when the anchor refusal just proved a path
                // diverges while invisible to `git diff` — the field gate
                // above withheld the stop, so the prose must not claim clean
                // either. Same discipline as the moved-tree branch beside it.
                // 日本語: …そしてアンカー拒否が、`git diff` から見えないまま乖離しているパスを証明した
                // 直後ではないこと — 上のフィールドゲートは停止を差し控えたので、文章もクリーンと
                // 主張してはならない。隣の「ツリーが動いた」分岐と同じ規律。
                'WARNING: 0 chunks, but a cached path dropped out of this ' +
                'capture while still on disk and diverges from HEAD (above): ' +
                'this is NOT a clean tree — the divergence is invisible to ' +
                '`git diff`. Re-run the review rather than reporting ' +
                'nothing to review.'
              : !treeHeldStill
                ? // …and NOT when the guard just proved the tree moved. The
                  // machine-readable stop is gated on `treeHeldStill`; this
                  // sentence was not, so the round printed "the working tree
                  // changed while the capture was being hashed" and "the working
                  // tree is clean" back to back and the orchestrator — which reads
                  // prose here — stopped on the second. The same contradiction the
                  // field-level gate closed, one layer up.
                  // 日本語: …そしてガードがツリーの移動を証明した直後ではないこと。機械可読な停止は
                  // `treeHeldStill` を条件にしているが、この文はそうではなかったため、ラウンドは
                  // 「ハッシュ中に作業ツリーが変わった」と「作業ツリーはクリーン」を続けて出力し、
                  // オーケストレーター — ここでは文章を読む — は後者で停止していた。フィールドレベルの
                  // ゲートが閉じたのと同じ矛盾が、1 層上で起きていた。
                  'WARNING: 0 chunks, but the working tree changed while the ' +
                  'capture was being hashed (above): this is NOT a clean tree. ' +
                  'Re-run the review rather than reporting nothing to review.'
                : // The shape that remains: the tree held still and no cached
                  // path diverges, but tracked paths carry a visibility bit
                  // (or the bits could not be enumerated), and the field gate
                  // above withheld the stop over it.
                  // 日本語: 残る形: ツリーは静止し、乖離するキャッシュ済みパスも無いが、追跡パスに
                  // 可視性ビットがある（またはビットを列挙できなかった）ため、上のフィールドゲートが
                  // 停止を差し控えた。
                  // 【補足】`(() => { ... })()` は即時実行関数式（IIFE）。式の中で一時変数 inv を
                  // 使うためのもの。
                  (() => {
                    const inv = invisibleTracked();
                    return inv === null
                      ? 'WARNING: 0 chunks, but the tracked-file visibility ' +
                          'bits could not be enumerated (`git ls-files -v` ' +
                          'failed): this is NOT a clean tree. Re-run the ' +
                          'review rather than reporting nothing to review.'
                      : `WARNING: 0 chunks, but ${inv.length} tracked ` +
                          'path(s) carry an --assume-unchanged/--skip-worktree ' +
                          `bit (e.g. ${display(inv[0].slice(0, 96))}): ` +
                          '`git diff` is blind to any edit on them, so this ' +
                          'is NOT a clean tree. Clear the bit(s) and re-run ' +
                          'the review rather than reporting nothing to review.';
                  })(),
    );
  }
  writeStderrLine(
    `Diff: ${plan.diffLines} lines (${plan.srcDiffLines} source, ` +
      `${plan.testDiffLines} test, ${plan.docsDiffLines} docs, ` +
      `${plan.generatedDiffLines} generated) -> ${plan.chunks.length} review chunk(s)`,
  );
  // 【補足】プランレポートが大きすぎて、エージェントの read_file 上限（READ_FILE_CHAR_CAP）を超えそうなら警告する。
  warnOnReportSize(out, READ_FILE_CHAR_CAP);
}

// 【補足】yargs のサブコマンド定義。packages/cli/src/commands/review.ts から `.command(captureLocalCommand)`
// で登録される。オプション: --out（必須）, --file, --target（既定 local）, --untracked（既定 true、
// `--no-untracked` で無効化）, --effort, --deadline, --cache。
export const captureLocalCommand: CommandModule = {
  command: 'capture-local',
  describe:
    'Capture staged + unstaged + untracked changes as one diff and partition it into review chunks',
  builder: (yargs) =>
    yargs
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Output JSON path for the chunk plan (will be overwritten)',
      })
      .option('file', {
        type: 'string',
        describe:
          'Scope the capture to a single path (a `/review <file-path>` target)',
      })
      .option('target', {
        type: 'string',
        default: 'local',
        describe:
          'Target suffix for the artifact names. Defaults to `local`; a `--file` review derives it from the file path and ignores this.',
      })
      .option('untracked', {
        type: 'boolean',
        default: true,
        describe:
          'Include untracked, non-ignored files. On by default: `git diff` cannot see them, so without this a brand-new file goes unreviewed.',
      })
      .option('effort', EFFORT_OPTION)
      .option('deadline', deadlineOption({ resumes: false }))
      .option('cache', {
        type: 'string',
        describe:
          "The previous local round's review cache — the file, or the " +
          'DIRECTORY holding it (`.qwen/review-cache`), in which case this ' +
          "command resolves this target's cache file — the same spelling " +
          'the plan publishes as `cachePath` — from the target IT derives. ' +
          'A path that does not exist yet is read as that directory unless ' +
          'it ends in `.json`. ' +
          'Prefer the directory for a file review: the target is ' +
          "this command's to compute, and a caller that predicts the name " +
          'gets it wrong for any non-canonical spelling. When the anchor ' +
          'validates — same identity, same HEAD — the capture is scoped to ' +
          'files whose content changed since that round, widened by one ' +
          'import hop; on any refusal it degrades to the full capture and ' +
          'says why.',
      }),
  handler: (argv) => {
    const args = argv as unknown as CaptureLocalArgs;
    // plan-diff's contract: a usage error (a TypeError) exits 2 and anything
    // else exits 1, each on one stderr line — a repairable invocation gets no
    // crash banner. Two rulings run first, before the tree is captured and
    // planned rather than at the plan write after that work is done: an
    // --out that is blank, repeated or names a directory (the check
    // `fetch-diff` and `issue-context` make), and the --deadline ruling, which covers both
    // bars and runs again inside `captureDeadline` (it is pure given the
    // environment).
    //
    // The one line is for the operator. It cannot say where an internal fault
    // happened — and a TypeError from a bug is classified as a usage error
    // here, as in plan-diff — so --debug prints the stack after it. Only
    // the flag: debug variables in the environment are set for other tools
    // (and by the dev launcher), and must not change what an operator sees.
    //
    // 日本語
    // plan-diff の契約: 使い方の誤り（TypeError）は終了コード 2、それ以外は 1 で、どちらも標準エラーに
    // 1 行だけ出す — 修正可能な呼び出しにクラッシュのバナーは出さない。2 つの判定を、ツリーの取得と
    // プラン作成の「後」のプラン書き込み時ではなく「先に」実行する: 空・重複・ディレクトリを指す
    // --out（`fetch-diff` と `issue-context` が行う検査）と、--deadline の判定（両方の上限を対象とし、
    // `captureDeadline` の中でも再実行される。環境が同じなら純粋関数なので問題ない）。
    //
    // その 1 行はオペレーター向けである。内部の不具合がどこで起きたかは言えない — しかもバグによる
    // TypeError も plan-diff と同様ここでは使い方の誤りに分類される — ので、--debug を付けると
    // その後にスタックトレースを出す。見るのはフラグだけ: 環境変数のデバッグ設定は他のツール向けに
    // （そして開発用ランチャーによって）設定されるもので、オペレーターが見るものを変えてはならない。
    try {
      assertWritableOutPath(args.out);
      validateDeadlineFlag(process.env, args.deadline);
      runCaptureLocal(args);
    } catch (err) {
      // writeStderrLineSafe, as in plan-diff: a broken stderr must not let
      // the throw escape the catch and lose the exit classification.
      // `commandPrefixed`: the scratch-directory guard names this command in
      // its own refusal, and a second prefix would double it.
      // 日本語: plan-diff と同じく writeStderrLineSafe を使う: 標準エラーが壊れていても、例外が catch から
      // 漏れて終了コードの分類が失われてはならない。`commandPrefixed`: 作業ディレクトリのガードは自身の
      // 拒否メッセージでこのコマンド名を出すので、2 重に接頭辞を付けないようにする。
      writeStderrLineSafe(
        commandPrefixed('capture-local', (err as Error).message),
      );
      if (argv['debug'] === true && err instanceof Error && err.stack) {
        writeStderrLineSafe(err.stack);
      }
      process.exitCode = err instanceof TypeError ? 2 : 1;
    }
  },
};
