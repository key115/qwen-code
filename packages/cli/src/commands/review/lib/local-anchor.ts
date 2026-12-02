/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The local review-fix loop's anchor: content-addressed per-file state.
//
// A PR round anchors on a commit sha. A local round has none — the reviewed
// state is a dirty working tree, and the local capture path is FORBIDDEN from
// writing to the index, the worktree, or any ref (`local-diff.ts` spells out
// why). So the anchor is content: `git hash-object` — no `-w`, computes and
// writes nothing — over every file the plan covered, plus the HEAD the diff
// was based against. The next round re-hashes the same paths and compares:
// under the same HEAD and the same model, a file whose bytes are identical to
// what the previous clean round reviewed is skipped, one import hop of
// dependents re-enters (same widening, same reasons as `fetch-pr --since`), and the
// rest is the delta.
//
// HEAD equality is a hard gate, not a convenience. The captured diff is
// HEAD-vs-worktree: if HEAD moved between rounds, the same worktree bytes
// describe a DIFFERENT change under review (a reset exposes commits the last
// round never saw), so content equality alone certifies nothing. A moved HEAD
// degrades to the full capture, with the reason said out loud.
//
// 日本語
// ローカルのレビュー修正ループにおけるアンカー（基準点）: 内容アドレス方式（content-addressed）のファイルごとの状態。
//
// PR のラウンドはコミット SHA をアンカーにする。ローカルのラウンドにはそれが無い — レビュー対象の状態は
// 未コミットの変更を含むワーキングツリーであり、ローカルの取得経路はインデックス、ワークツリー、ref への書き込みを
// 禁じられている（理由は `local-diff.ts` に詳しい）。そこでアンカーを内容にする: 計画が対象にした全ファイルに対する
// `git hash-object`（`-w` なしで、計算するだけで何も書かない）と、差分の基準になった HEAD。次のラウンドは同じパスを
// 再ハッシュして比較する: 同じ HEAD・同じモデルのもとで、前回のクリーンなラウンドがレビューしたものとバイトが同一の
// ファイルはスキップし、そのファイルを import している依存先を 1 ホップ分だけ再び対象に入れ（`fetch-pr --since` と同じ
// 拡張・同じ理由）、残りが差分（delta）になる。
//
// HEAD の一致は便宜ではなく必須の関門。取得する差分は HEAD 対ワークツリーなので、ラウンド間で HEAD が動くと、
// 同じワークツリーのバイトが*別の*変更を表す（reset すると前回のラウンドが見ていないコミットが露出する）ため、
// 内容の一致だけでは何も保証できない。HEAD が動いたら全体取得に戻し、その理由をはっきり伝える。
//
// 【補足】このファイルの役割: ローカル増分レビューのための「ファイル同一性（identity）」の計算と比較。
// - 主な呼び出し元: ../capture-local.ts（hashWorktreeFiles / revisionIdentities / invisibleTrackedPaths /
//   isPathProvablyAbsent / changedSince / movedSince / stateIdOf / readLocalCacheFromBytes）、
//   ./file-verdicts.ts（renderingAttributes / UNHASHABLE）。
// - 同一性の文字列形式は `<mode>:<blob oid>[:<描画属性>]`（例: `100644:ab12…:diff=unspecified,binary=…`）。
// - 測定できない状態は UNHASHABLE（自分自身とも等しくならない）にして、毎ラウンド再レビューさせる。
//   設計方針は一貫して「過剰レビューは許容、見落とし（誤って変更なしと認定）は不可」（fail closed）。

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gitOpt, gitRaw, gitWithInput, gitWithInputRaw } from './git.js';
import { LITERAL_PATHSPECS } from './diff-flags.js';

/**
 * Per-file identity for a path whose state CANNOT be captured: a directory
 * (an embedded repo / submodule gitlink above all), a FIFO, an unreadable
 * file, a plan path git C-quoted into something no stat can find. Never
 * compares equal — not even to itself — so such a path re-enters the scope
 * every round. Over-review is the affordable direction; the previous cut
 * mapped all of these to `absent`, where a submodule pointer change compared
 * "unchanged" forever and silently left incremental scope.
 *
 * 日本語
 * 状態を取得*できない*パスに対するファイルごとの同一性: ディレクトリ（何よりも埋め込みリポジトリ / サブモジュールの
 * gitlink）、FIFO、読めないファイル、Git が C 形式でクォートしたため stat で見つからない計画上のパスなど。
 * 決して等しいと比較されない — 自分自身とさえ — ので、そうしたパスは毎ラウンド対象に戻る。過剰レビューは
 * 許容できる方向。以前の実装はこれらをすべて `absent` に対応付けていたため、サブモジュールのポインタ変更が
 * 永遠に「変更なし」と比較され、黙って増分の対象から外れていた。
 */
export const UNHASHABLE = 'unhashable';

/**
 * Fail-closed absence probe: may return true ONLY for a path that is
 * genuinely gone — every other shape (unreadable, unstatable, running
 * through a regular-file component) is UNMEASURABLE and must re-enter scope.
 *
 * The leaf must fail lstat with ENOENT; any other errno refuses. On POSIX
 * that suffices — a regular-file intermediate raises ENOTDIR. Windows
 * reports ENOENT for that same shape (the R19-3 incident), so the nearest
 * existing ancestor is probed: absence is provable only when that ancestor
 * is a DIRECTORY; a regular-file ancestor keeps the path unmeasurable.
 *
 * The ancestor probe deliberately uses statSync, not lstatSync: a symlink
 * resolving to a directory is traversable, so an ENOENT leaf below it is
 * genuinely absent. lstatSync reads the link itself, reports "not a
 * directory", and would turn every deleted path under a symlinked
 * intermediate into permanent re-review. A symlink to a file still resolves
 * to a non-directory (refused), and a broken link throws ENOENT, which
 * continues the walk upward.
 *
 * One enumeration may share its ancestor probes: pass a Map keyed by absolute
 * path and decided verdicts are reused across paths. See the walk below.
 *
 * 日本語
 * 失敗側に倒す「不在」判定: true を返してよいのは本当に存在しないパスだけ — それ以外の状態（読めない、
 * stat できない、通常ファイルを途中の要素として経由する）はすべて*測定不能*であり、対象に戻さなければならない。
 *
 * 末端（leaf）は lstat が ENOENT で失敗しなければならず、他の errno なら拒否する。POSIX ではこれで十分 —
 * 途中が通常ファイルなら ENOTDIR になる。Windows は同じ形に ENOENT を返す（R19-3 の事例）ので、存在する最も近い
 * 祖先を調べる: 不在を証明できるのはその祖先が*ディレクトリ*の場合だけで、祖先が通常ファイルならパスは測定不能のまま。
 *
 * 祖先の判定には lstatSync ではなくあえて statSync を使う: ディレクトリへ解決されるシンボリックリンクは通過できるので、
 * その下で ENOENT になる末端は本当に存在しない。lstatSync はリンク自体を読んで「ディレクトリではない」と報告し、
 * シンボリックリンクを途中に含む削除済みパスをすべて永久に再レビューさせてしまう。ファイルへのシンボリックリンクは
 * やはり非ディレクトリに解決され（拒否）、壊れたリンクは ENOENT を投げて、さらに上へたどる。
 *
 * 1 回の列挙の中では祖先の判定結果を共有できる: 絶対パスをキーとする Map を渡すと、決定済みの判定が
 * パス間で再利用される。下のたどり処理を参照。
 * 【補足】引数 ancestorProbes?（`?` は省略可能な引数）は呼び出し元（このファイルの invisibleTrackedPaths() や
 * ../capture-local.ts）が 1 回の列挙ごとに作って渡すメモ。
 */
export function isPathProvablyAbsent(
  repoRoot: string,
  relativePath: string,
  ancestorProbes?: Map<string, boolean>,
): boolean {
  const candidate = join(repoRoot, relativePath);
  try {
    lstatSync(candidate);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }

  // A sparse-checkout repo flags every out-of-cone path, all absent with
  // unmaterialized ancestors: re-walking the same missing chain to the root
  // once per path multiplied the metadata calls by depth+1, on Windows the
  // slowest calls there are (R1-6). The optional memo — scoped by the caller
  // to ONE enumeration — shares the decision: every stored entry is an
  // actually-probed result, one statSync verdict plus that same verdict
  // propagated down the chain this walk itself probed ENOENT, and a walk
  // starting from any of those ancestors makes the identical probes and
  // decides identically. The leaf lstat never enters the memo — it is
  // per-path, and an existing path is never exempt. A non-ENOENT probe
  // stores false: unmeasurable is not absent, and the memo must not launder
  // it into an exemption.
  //
  // 日本語
  // スパースチェックアウト（sparse-checkout）のリポジトリでは、範囲（cone）外のパスがすべてフラグ付きで、
  // いずれも祖先ごと実体化されていない: パスごとに同じ欠けた祖先の連鎖をルートまでたどり直すと、
  // メタデータ呼び出しが（深さ+1）倍になり、Windows ではそれが最も遅い呼び出しだった（R1-6）。
  // 任意のメモ — 呼び出し側が「1 回の列挙」に範囲を限定する — で判定を共有する: 保存される各エントリは
  // 実際に調べた結果（statSync の判定 1 つと、このたどりが ENOENT と確認した連鎖へ伝播させた同じ判定）であり、
  // それらの祖先のどれから始めたたどりも同一の判定を行い同一の結論になる。末端の lstat はメモに入れない —
  // パスごとのものであり、存在するパスが免除されることはない。ENOENT 以外の判定結果は false を保存する:
  // 測定不能は不在ではなく、メモがそれを免除に「洗浄」してはならない。
  // 【補足】`for (;;)` は無限ループ。ルート（dirname(x) === x）に達するか判定が決まると return で抜ける。
  let ancestor = dirname(candidate);
  const walked: string[] = [];
  const decide = (verdict: boolean): boolean => {
    if (ancestorProbes) {
      for (const w of walked) ancestorProbes.set(w, verdict);
    }
    return verdict;
  };
  for (;;) {
    const memoized = ancestorProbes?.get(ancestor);
    if (memoized !== undefined) return decide(memoized);
    try {
      const verdict = statSync(ancestor).isDirectory();
      ancestorProbes?.set(ancestor, verdict);
      return decide(verdict);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        ancestorProbes?.set(ancestor, false);
        return decide(false);
      }
    }
    walked.push(ancestor);
    const parent = dirname(ancestor);
    if (parent === ancestor) return false;
    ancestor = parent;
  }
}

// 【補足】ローカルレビューのキャッシュ候補（capture-local が書き、Step 8 で確定キャッシュに昇格される）。
// `v: 1` はリテラル型（値が 1 のみ許される型）で、形式のバージョンを表す。
export interface LocalCacheCandidate {
  v: 1;
  target: string;
  /** null on an unborn HEAD (repo with no commits). （HEAD が未生成（コミットの無いリポジトリ）なら null。） */
  headSha: string | null;
  /** path → `<mode>:<blob>` identity, for every file the plan covered. （パス → `<mode>:<blob>` の同一性。計画が対象にした全ファイル分。） */
  files: Record<string, string>;
  /** Content-addressed id of the whole reviewed state, for display and logs. （レビュー済み状態全体の内容アドレス ID。表示とログ用。） */
  stateId: string;
  /**
   * The repo-relative path `target` was flattened from, on a file review.
   *
   * `safeTarget` is not injective — `src/foo.ts` and `src_foo.ts` flatten to
   * one token — and the cache is keyed by the token, so the token alone
   * cannot tell two files apart. Absent on a plain `local` round, which has
   * no single source.
   *
   * 日本語
   * ファイルレビューの場合に、`target` の平坦化元となったリポジトリ相対パス。
   *
   * `safeTarget` は単射ではない — `src/foo.ts` と `src_foo.ts` は同じトークンに平坦化される — うえ、
   * キャッシュはトークンをキーにしているので、トークンだけでは 2 つのファイルを区別できない。
   * 単一の対象を持たない通常の `local` ラウンドでは存在しない。
   */
  source?: string;
  /**
   * The identity reviewing this round, provider-qualified, as the runtime
   * published it — written by the CAPTURE, not merged in afterwards.
   *
   * Step 8 used to add it from `{{model}}`, which interpolates the BARE model
   * id: two provider configurations exposing one model name recorded the same
   * token and passed each other's same-model gate, which is the contract's
   * whole point. ABSENT when the runtime published no identity: the gate
   * reads absence as a mismatch — an unverifiable contract is a failed one —
   * and `cache-commit` promotes such a candidate as the findings ledger
   * alone, with none of the anchor state above.
   *
   * 日本語
   * このラウンドをレビューする主体の識別子（プロバイダー修飾付き、ランタイムが公開したもの）— 後から
   * マージするのではなく、*取得処理*が書き込む。
   *
   * 以前は Step 8 が `{{model}}` から追加していたが、これは*素の*モデル ID を埋め込む: 同じモデル名を公開する
   * 2 つのプロバイダー設定が同じトークンを記録し、互いの「同一モデル」関門を通過してしまう — それこそが契約の
   * 存在意義なのに。ランタイムが識別子を公開しなかった場合は*存在しない*: 関門は不在を不一致と読む
   * （検証できない契約は失敗した契約）。`cache-commit` はそうした候補を、上のアンカー状態を一切含めず、
   * 指摘の台帳（findings ledger）だけとして昇格する。
   */
  lastModelId?: string;
  /**
   * Did the capture that wrote this include untracked files?
   *
   * A later round that sees LESS cannot certify this state: absent untracked
   * paths would read as vanished rather than out of scope.
   *
   * 日本語
   * これを書いた取得処理は未追跡ファイルを含めていたか?
   *
   * より*少なく*見る後のラウンドはこの状態を保証できない: 存在しない未追跡パスが、対象外ではなく
   * 消えたものと読まれてしまう。
   */
  untracked?: boolean;
}

/**
 * The cache Step 8 writes from a candidate — the candidate's fields plus the
 * model-written ledger (`round`, `findings`, …). Only the fields the scoping
 * decision reads are typed; the rest ride as data. `lastModelId` may be
 * absent — a cache written before it moved into the capture — which the gate
 * treats as a mismatch, so such a cache costs a full round and never a wrong
 * scope. (A ledger-only promotion carries none of the anchor fields at all,
 * so `readLocalCache` returns null for it: no anchor, the ledger still read.)
 *
 * 日本語
 * Step 8 が候補から書き込むキャッシュ — 候補のフィールドに、モデルが書いた台帳（`round`、`findings` など）を
 * 加えたもの。型付けしているのは対象範囲の決定が読むフィールドだけで、残りはデータとして運ばれる。
 * `lastModelId` は存在しないことがある（それが取得処理に移る前に書かれたキャッシュ）が、関門はそれを不一致として
 * 扱うので、そうしたキャッシュは 1 回の全体ラウンドのコストになるだけで、誤った対象範囲にはならない。
 * （台帳のみの昇格はアンカー用フィールドを一切持たないので、`readLocalCache` は null を返す: アンカーは無いが、
 * 台帳は引き続き読まれる。）
 * 【補足】`type A = B` は型エイリアス。現状は LocalCacheCandidate と同じ型に別名を付けているだけ。
 */
export type LocalReviewCache = LocalCacheCandidate;

/**
 * The per-file identity of `paths`' current worktree state, batched.
 *
 * An identity is `<mode>:<blob>` — `git hash-object` computes the blob id git
 * WOULD store (content-addressed, indifferent to mtime and the index), and
 * the mode prefix carries what content alone cannot: an exec-bit flip or a
 * file↔symlink typechange is its own diff lines, so identical bytes under a
 * different mode are NOT an identical change. Symlinks hash their link text
 * at 120000, exactly what `git diff` renders. Anything that cannot be
 * captured faithfully is `UNHASHABLE`, which never compares equal.
 *
 * 日本語
 * `paths` の現在のワークツリー状態に対するファイルごとの同一性を、まとめて計算する。
 *
 * 同一性は `<mode>:<blob>` — `git hash-object` は Git が保存する*であろう* blob ID を計算し（内容アドレスで、
 * mtime やインデックスには左右されない）、モードの接頭辞は内容だけでは表せないものを運ぶ: 実行ビットの反転や
 * ファイル↔シンボリックリンクの種類変更はそれ自体が差分の行になるので、モードが違えば同じバイトでも同一の変更ではない。
 * シンボリックリンクはリンク文字列をモード 120000 でハッシュし、これは `git diff` の描画とまったく同じ。
 * 忠実に取得できないものはすべて `UNHASHABLE` で、決して等しいと比較されない。
 *
 * 【補足】処理の流れ:
 * 1. 重複除去 → 各パスを lstat して種類で分岐（U+FFFD を含む名前・stat 不可・FIFO 等は UNHASHABLE、
 *    シンボリックリンクはリンク文字列をハッシュ、ディレクトリは gitlinkIdentity()、通常ファイルはモードを記録）。
 * 2. 通常ファイルは 200 件ずつ `git hash-object` でまとめてハッシュ（失敗したバッチは 1 件ずつやり直す）。
 * 3. renderingAttributes() で描画に関わる属性を取得し、同一性の末尾に付ける。
 */
export function hashWorktreeFiles(
  repoRoot: string,
  paths: readonly string[],
): Record<string, string> {
  // Dedup at the module boundary: `check-attr` answers once per input
  // OCCURRENCE, so a caller that lists a path twice — two open Criticals
  // cite the same file in an ordinary ledger — appends the rendering suffix
  // once per listing and forges an identity that never matches the cache's
  // single-suffix one. The blocker date then reads that file as "moved"
  // under every possible tree state, for ever.
  // 日本語: モジュールの境界で重複を除く: `check-attr` は入力の*出現*ごとに 1 回答えるので、同じパスを 2 回挙げる
  // 呼び出し側（普通の台帳で、未解決の重大指摘 2 件が同じファイルを引用している場合など）は、描画属性の接尾辞を
  // 列挙の回数だけ付けてしまい、キャッシュ側の接尾辞 1 つの同一性と決して一致しない同一性を作り出す。すると
  // ブロッカーの日付判定は、どんなツリー状態でもそのファイルを「動いた」と読み続けることになる。
  paths = [...new Set(paths)];
  // Null prototype: a file legally named `__proto__` must store and read as
  // an ordinary own key. On a plain object the assignment hits the inherited
  // setter (a silent no-op) and the read returns Object.prototype — the file
  // could never enter a delta in any round.
  // 日本語: null プロトタイプ: `__proto__` という正当な名前のファイルも普通の自前のキーとして保存・読み出しできる
  // ようにする。普通のオブジェクトでは代入が継承されたセッターに当たって黙って無視され、読み出しは Object.prototype を
  // 返す — そのファイルはどのラウンドでも差分に入れなくなる。
  // 【補足】Object.create(null) はプロトタイプを持たない「素の辞書」を作る。Java の HashMap に近い使い方をしたい
  // ときの JS の定石（`Map` を使わないのは、結果を JSON としてそのまま保存するため【推測】）。
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  const hashable: string[] = [];
  const modes: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const p of paths) {
    // `lstat`, not `stat`: a symlink's identity is its LINK TEXT at mode
    // 120000 — exactly what `git diff` renders — not the target's bytes.
    // Following the link let a retargeted symlink whose new target happened
    // to hold equal content compare "unchanged".
    // A path carrying U+FFFD is a decode, not a name. The capture pins
    // `core.quotePath=false` and decodes with `toString('utf8')`, so every
    // invalid byte folds to the replacement character — and when a file
    // LITERALLY named with U+FFFD exists beside such a path, the two fold to
    // one key: `lstat` succeeds on the real one, the invalid-byte sibling
    // inherits its identity, is never hashed, and its changes compare
    // unchanged for ever. That is the fail-open this identity exists to
    // close, and the `lstat` guard below cannot see it because the stat
    // SUCCEEDS.
    //
    // Over-review is the affordable direction, and a filename holding a real
    // U+FFFD is rare enough that paying for it every round costs nothing
    // measurable.
    //
    // 日本語
    // `stat` ではなく `lstat`: シンボリックリンクの同一性は、リンク先のバイトではなくモード 120000 の*リンク文字列* —
    // `git diff` が描画するものそのもの。リンクをたどっていると、リンク先を変えたシンボリックリンクが、たまたま同じ
    // 内容を持つ新しいリンク先を指すと「変更なし」と比較されてしまった。
    // U+FFFD を含むパスは名前ではなくデコード結果。取得処理は `core.quotePath=false` に固定し `toString('utf8')` で
    // デコードするので、不正なバイトはすべて置換文字に変わる — そして文字どおり U+FFFD を名前に含むファイルが隣に
    // 存在すると、2 つは同じキーに畳み込まれる: 本物のほうで `lstat` が成功し、不正バイトの兄弟はその同一性を受け継ぎ、
    // 一度もハッシュされず、その変更は永遠に「変更なし」と比較される。これはこの同一性が塞ぐべき「開いた側への失敗
    // （fail-open）」であり、stat が*成功する*ので下の `lstat` の関門では検出できない。
    //
    // 過剰レビューは許容できる方向であり、本物の U+FFFD を含むファイル名は十分稀なので、毎ラウンドそのコストを
    // 払っても測定できるほどの負担にはならない。
    if (p.includes('\ufffd')) {
      out[p] = UNHASHABLE;
      continue;
    }
    let st;
    try {
      st = lstatSync(join(repoRoot, p));
    } catch {
      // No stat-able file. A genuine deletion lands here — but so does a
      // plan path git C-quoted out of an invalid-UTF-8 filename, whose REAL
      // file exists and changes. The two are indistinguishable at this
      // layer, and treating both as a stable "absent" identity let the
      // second kind compare unchanged forever. UNHASHABLE re-reviews both
      // every round; a deletion's diff section is small, and over-review is
      // the affordable direction.
      // 日本語: stat できるファイルが無い。本当の削除はここに来る — が、不正な UTF-8 のファイル名から Git が
      // C 形式でクォートした計画上のパスもここに来る。その*本物の*ファイルは存在し、変更される。この層では両者を
      // 区別できず、どちらも安定した「不在」の同一性として扱うと、後者が永遠に「変更なし」と比較されてしまった。
      // UNHASHABLE なら両方を毎ラウンド再レビューする。削除の差分の節は小さく、過剰レビューは許容できる方向。
      out[p] = UNHASHABLE;
      continue;
    }
    if (st.isSymbolicLink()) {
      try {
        // RAW BYTES: git identities and diffs use the link text's bytes, and
        // a default-encoding readlink round-trips through a JS string where
        // invalid UTF-8 collapses to U+FFFD — two distinct targets could
        // then share one identity and a retarget compare "unchanged".
        // 日本語: 生のバイト列: Git の同一性と差分はリンク文字列のバイトを使うが、既定のエンコーディングの readlink は
        // JS 文字列を経由し、不正な UTF-8 が U+FFFD に潰れる — 異なる 2 つのリンク先が 1 つの同一性を共有し、
        // リンク先の変更が「変更なし」と比較され得る。
        const target = readlinkSync(join(repoRoot, p), { encoding: 'buffer' });
        const oid = gitWithInput(target, [
          '-C',
          repoRoot,
          'hash-object',
          '--stdin',
        ]);
        out[p] = `120000:${oid}`;
      } catch {
        out[p] = UNHASHABLE;
      }
    } else if (st.isFile()) {
      // The mode is part of the identity: `git diff` reports an exec-bit
      // flip as its own lines, so identical bytes under a flipped bit are
      // NOT an identical change. USER bit only (S_IXUSR) — git canonicalizes
      // regular-file modes on that bit alone, and masking all three classes
      // held the identity still across a chmod git visibly reports (0755 →
      // 0655 prints old/new mode lines while g+other bits kept 0o111 truthy).
      // 日本語: モードは同一性の一部: `git diff` は実行ビットの反転を独自の行として報告するので、ビットが反転していれば
      // 同じバイトでも同一の変更ではない。見るのは*所有者*ビット（S_IXUSR）だけ — Git は通常ファイルのモードを
      // そのビットだけで正規化しており、3 つのクラスすべてをマスクすると、Git が目に見えて報告する chmod
      // （0755 → 0655 は old/new mode 行を出すが、グループ・その他のビットで 0o111 は真のまま）でも同一性が変わらなかった。
      modes[p] = (st.mode & 0o100) !== 0 ? '100755' : '100644';
      hashable.push(p);
    } else if (st.isDirectory()) {
      // A directory in the population is normally a submodule GITLINK (the
      // pinned diff flags keep them visible; a plain directory subject is
      // excluded upstream). Recorded UNHASHABLE it never equals itself, so
      // a dirty pointer wedged the unchanged-since stop for the change
      // set's whole lifetime (R22-1) — yet git measures this identity for
      // itself. A gitlink whose HEAD is readable AND whose content is clean
      // records `160000:<oid>`, the exact identity `revisionIdentities`
      // reads out of `ls-tree`; a content-dirty or unreadable submodule
      // stays UNHASHABLE — the pointer oid says nothing about internal
      // edits, and unmeasurable is uncertifiable.
      // 日本語: 対象集合の中のディレクトリは、通常はサブモジュールの GITLINK（固定の差分フラグでこれは見えるまま。
      // 普通のディレクトリの対象は上流で除外される）。UNHASHABLE と記録すると自分自身とも等しくならないので、
      // ポインタが汚れていると、変更セットの存続期間中ずっと「前回から変更なし」による停止を詰まらせた（R22-1）—
      // しかし Git はこの同一性を自分で測定できる。HEAD が読めて内容がクリーンな gitlink は `160000:<oid>`、
      // つまり `revisionIdentities` が `ls-tree` から読むのとまったく同じ同一性を記録する。内容が汚れているか
      // 読めないサブモジュールは UNHASHABLE のまま — ポインタの oid は内部の編集について何も語らず、測定できないものは保証できない。
      out[p] = gitlinkIdentity(repoRoot, p);
    } else {
      // FIFOs, sockets, and any other shape: not capturable.
      // FIFO、ソケット、その他の形: 取得できない。
      out[p] = UNHASHABLE;
    }
  }
  // 【補足】hash-object に一度に渡すパス数。コマンドライン長の上限とプロセス起動回数の折り合い【推測】。
  const BATCH = 200;
  for (let i = 0; i < hashable.length; i += BATCH) {
    const batch = hashable.slice(i, i + BATCH);
    const res = gitOpt('-C', repoRoot, 'hash-object', '--', ...batch);
    const lines = res === null ? null : res.split('\n');
    if (lines !== null && lines.length === batch.length) {
      batch.forEach((p, j) => (out[p] = `${modes[p]}:${lines[j]}`));
      continue;
    }
    // The batch failed as a unit (one unreadable file fails them all) —
    // re-try one by one so a single pathological file costs itself, not
    // its 199 neighbours.
    // 日本語: バッチは 1 単位として失敗する（読めないファイルが 1 つあると全体が失敗する）—
    // 1 件ずつやり直し、問題のある 1 ファイルが自分の分だけコストを負い、隣の 199 件を巻き込まないようにする。
    for (const p of batch) {
      const oid = gitOpt('-C', repoRoot, 'hash-object', '--', p);
      out[p] = oid === null ? UNHASHABLE : `${modes[p]}:${oid}`;
    }
  }
  // …and how each one RENDERS, which mode and blob cannot say. `binary`,
  // `-diff` and `text` turn a section from readable hunks into "Binary files
  // … differ" while every byte and mode stands still, so a round that read
  // only the marker and a round where the attribute is gone compared equal
  // and the newly-readable section was sliced out of scope.
  //
  // Per file rather than as one digest beside the map, and asked of git
  // rather than re-derived. A digest over the attribute SOURCES diverged from
  // git's own resolution in every corner anyone looked at — a relative
  // `core.attributesFile` resolves against the repo root, not the process
  // cwd; a linked worktree honours the COMMONDIR's `info/attributes`;
  // `diff.<driver>.binary` flips the rendering from config, which no
  // attributes file mentions — and each divergence left the digest equal
  // while the rendering moved. It also could not survive a changing path set:
  // one new file changed the digest and refused the anchor. Folded in here,
  // the existing per-path comparison handles all of it.
  //
  // 日本語
  // …そして各ファイルがどう*描画*されるか。これはモードと blob では表せない。`binary`、`-diff`、`text` は、
  // バイトもモードも変わらないまま、節を読めるハンクから "Binary files … differ" に変える。そのため、マーカーしか
  // 読めなかったラウンドと、その属性が消えたラウンドが等しいと比較され、新たに読めるようになった節が対象から切り出されていた。
  //
  // マップの横に 1 つのダイジェストを置くのではなくファイルごとに、そして自前で導出せず Git に尋ねる。属性の
  // *定義元*に対するダイジェストは、誰が調べたどの隅でも Git 自身の解決結果とずれた — 相対パスの
  // `core.attributesFile` はプロセスのカレントディレクトリではなくリポジトリルート基準で解決される、リンクされた
  // ワークツリーは COMMONDIR の `info/attributes` に従う、`diff.<driver>.binary` は属性ファイルのどこにも書かれない
  // 設定から描画を反転させる — そしてどのずれでも、描画が変わったのにダイジェストは同じままだった。さらにパスの集合が
  // 変わると耐えられなかった: 新しいファイルが 1 つ増えるとダイジェストが変わり、アンカーが拒否された。ここに
  // 畳み込めば、既存のパスごとの比較ですべてを扱える。
  const attrs = renderingAttributes(repoRoot, hashable);
  for (const p of hashable) {
    if (out[p] === UNHASHABLE) continue;
    const a = attrs[p];
    // A path git could not answer for takes UNHASHABLE, not a placeholder
    // component: a placeholder equals itself, so two rounds that both failed
    // to read the attributes would compare "unchanged" and certify a
    // rendering neither had seen — the same fail-open this whole field
    // exists to close. UNHASHABLE re-reviews it instead.
    //
    // …and when the answer ITSELF is UNHASHABLE — a driver name that did not
    // survive the decode — the WHOLE identity takes it: appending the slot
    // composed `100644:<blob>:unhashable`, which equals itself across
    // rounds, so a rendering flip moved nothing and the section was sliced
    // out of scope carrying the previous verdict. What cannot be named
    // faithfully cannot be certified — the module's own standard, applied
    // to the identity and not just the slot.
    //
    // 日本語
    // Git が答えられなかったパスは、プレースホルダの要素ではなく UNHASHABLE にする: プレースホルダは自分自身と
    // 等しいので、どちらも属性の読み取りに失敗した 2 つのラウンドが「変更なし」と比較され、どちらも見ていない描画を
    // 保証してしまう — このフィールド全体が塞ぐために存在する fail-open そのもの。UNHASHABLE なら代わりに再レビューする。
    //
    // …そして答え*自体*が UNHASHABLE の場合（デコードを生き延びなかったドライバ名）は、同一性*全体*をそれにする:
    // 枠に追記すると `100644:<blob>:unhashable` になり、これはラウンド間で自分自身と等しいので、描画が反転しても何も
    // 動かず、節は前回の判定を持ったまま対象から切り出された。忠実に名前を付けられないものは保証できない — この
    // モジュール自身の基準を、枠だけでなく同一性全体に適用する。
    out[p] =
      a === undefined || a === UNHASHABLE ? UNHASHABLE : `${out[p]}:${a}`;
  }
  return out;
}

/**
 * The effective rendering attributes of each path, as GIT reports them.
 *
 * `git check-attr` answers under every source git honours, in git's own
 * precedence, with git's own path resolution — `.gitattributes` at any level,
 * `.git/info/attributes`, the COMMONDIR's copy in a linked worktree,
 * `core.attributesFile` resolved the way git resolves it, and the config-side
 * diff drivers a hand-derivation cannot see at all.
 *
 * A path git could not answer for gets `'unknown'` from the caller, which
 * never equals a real answer — an unavailable probe must not certify the
 * state it could not read.
 *
 * 日本語
 * 各パスの実効的な描画属性を、*Git が*報告するとおりに返す。
 *
 * `git check-attr` は Git が従うすべての定義元のもとで、Git 自身の優先順位と Git 自身のパス解決で答える —
 * 任意の階層の `.gitattributes`、`.git/info/attributes`、リンクされたワークツリーでの COMMONDIR 側の写し、
 * Git の解決方法で解決された `core.attributesFile`、そして手作業の導出ではまったく見えない設定側の diff ドライバ。
 *
 * Git が答えられなかったパスは呼び出し側で `'unknown'` になり、本物の答えとは決して等しくならない —
 * 利用できなかった調査が、読めなかった状態を保証してはならない。
 * 【補足】【注意: 実装との差異】実際の呼び出し側（hashWorktreeFiles / revisionIdentities）は答えの無いパスを
 * `'unknown'` ではなく UNHASHABLE にしている（上のコメント「A path git could not answer for takes UNHASHABLE」参照）。
 */
export function renderingAttributes(
  repoRoot: string,
  paths: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  if (paths.length === 0) return out;
  // `diff` alone would miss the two that set it indirectly: `binary` implies
  // `-diff -text`, and `text` decides eol normalisation, which changes the
  // bytes a hunk shows.
  // 日本語: `diff` だけでは、間接的にそれを設定する 2 つを見落とす: `binary` は `-diff -text` を含意し、
  // `text` は改行コード（eol）の正規化を決め、ハンクに表示されるバイトを変える。
  const ATTRS = ['diff', 'binary', 'text'];
  let raw: string;
  try {
    // `-z` on both sides: NUL-delimited input and output, so a path holding a
    // newline or a colon cannot forge a record — the same reason every
    // listing in this file is byte-faithful.
    //
    // …and RAW, because the convenience wrapper is not. Its `.trim()` eats a
    // leading whitespace byte — legal in a path on Linux and macOS — so the
    // first record's echoed key stops matching the path that was asked
    // about, and every record shifts onto a phantom key: the path gets a
    // MALFORMED identity instead of an honest `UNHASHABLE`. That fails OPEN
    // in one direction, because the stolen record is the `diff` attribute, so
    // a `diff=<driver>` path never folds its driver's `binary` setting in and
    // the config-side binary↔text flip this whole function exists to track
    // goes invisible. The `\r\n` → `\n` rewrite can collide one record's key
    // with a sibling's the same way.
    //
    // 日本語
    // 両側で `-z`: 入出力とも NUL 区切りなので、改行やコロンを含むパスがレコードを偽造できない — このファイルの
    // あらゆる一覧がバイト単位で忠実なのと同じ理由。
    //
    // …そして*生*（RAW）で受け取る。便利なラッパーはそうではないから。ラッパーの `.trim()` は先頭の空白バイト
    // （Linux と macOS ではパスに使える）を食べてしまうので、最初のレコードのエコーされたキーが問い合わせたパスと
    // 一致しなくなり、以降のすべてのレコードが存在しないキーへずれる: パスは正直な `UNHASHABLE` ではなく*壊れた*同一性を
    // 得る。これは一方向に OPEN 側へ失敗する。奪われたレコードは `diff` 属性なので、`diff=<driver>` のパスはドライバの
    // `binary` 設定を畳み込めず、この関数全体が追跡するために存在する設定側の binary↔text 反転が見えなくなる。
    // `\r\n` → `\n` の書き換えも、同じようにあるレコードのキーを兄弟のキーと衝突させ得る。
    raw = gitWithInputRaw(Buffer.from(`${paths.join('\0')}\0`), [
      '-C',
      repoRoot === '' ? '.' : repoRoot,
      'check-attr',
      '--stdin',
      '-z',
      ...ATTRS,
    ]);
  } catch {
    return out; // every path falls back to `'unknown'` （すべてのパスが `'unknown'` 扱いにフォールバックする）
  }
  // Records are `<path> NUL <attr> NUL <value> NUL`, repeated.
  // レコードは `<path> NUL <attr> NUL <value> NUL` の繰り返し。
  const drivers = new Set<string>();
  // Structured path → driver, recorded while the records are parsed, because
  // the comma-joined serialization cannot be re-parsed on the way back: a
  // driver NAME may contain a comma (`*.bin diff=a,b` is a legal gitattributes
  // line), and a `split(',')` match can never equal such a value — the fold
  // below would silently drop its `binary` flag from the identity, leaving
  // the identity still across a flip that changes the rendering.
  // 日本語: 構造化した パス → ドライバ の対応を、レコードの解析中に記録する。カンマ区切りの直列化結果は後で
  // 再解析できないため: ドライバ*名*はカンマを含み得て（`*.bin diff=a,b` は正当な gitattributes の行）、`split(',')` の
  // 照合はそうした値と決して一致しない — 下の畳み込みがその `binary` フラグを黙って同一性から落とし、描画が変わる
  // 反転でも同一性が変わらないままになる。
  const diffDriverByPath = Object.create(null) as Record<string, string>;
  /** Paths whose driver name did not survive the decode — see below. （ドライバ名がデコードを生き延びなかったパス — 下を参照。） */
  const undecodableDriver = new Set<string>();
  /** Paths whose `diff` answer cannot name a rendering state — see below. （`diff` の答えが描画状態を特定できないパス — 下を参照。） */
  const ambiguousDiff = new Set<string>();
  const f = raw.split('\0');
  // 【補足】3 要素ずつ（パス, 属性名, 値）読み進める。`const [a, b, c] = [...]` は配列の分割代入。
  for (let i = 0; i + 2 < f.length; i += 3) {
    const [path, attr, value] = [f[i], f[i + 1], f[i + 2]];
    if (path === undefined || attr === undefined || value === undefined) break;
    if (attr === 'diff') {
      // EVERY answer is a driver candidate: `set`, `unset` and `unspecified`
      // are legal driver NAMES too (`data.bin diff=set`), answered by
      // `check-attr` byte-identically to the like-spelled attribute states —
      // **and so is the EMPTY one.** `*.dat diff=` is a legal attributes
      // line, `check-attr --stdin -z` answers it with an empty value, and
      // `git config diff..binary true` flips that section between readable
      // hunks and "Binary files differ" with the mode and the blob standing
      // still (verified against git 2.47.3). Excluding it was the same
      // family's last entrance, left open by the fix that closed the others
      // while its own comment claimed every answer was covered.
      // Excluding those spellings left such a driver's `diff.<name>.binary`
      // out of the fold — `git diff` flips the section between readable
      // hunks and "Binary files differ" while the identity stands still.
      // The fold below still asks the CONFIG first, so a plain state answer
      // with no driver so named costs one probe and folds nothing.
      //
      // 日本語
      // *すべての*答えがドライバ候補: `set`、`unset`、`unspecified` も正当なドライバ*名*であり（`data.bin diff=set`）、
      // `check-attr` は同じ綴りの属性状態とバイト単位で同一に答える — **そして*空*の答えもそう。** `*.dat diff=` は
      // 正当な属性行で、`check-attr --stdin -z` は空の値で答え、`git config diff..binary true` はモードも blob も
      // 変わらないまま、その節を読めるハンクと "Binary files differ" の間で反転させる（git 2.47.3 で検証）。
      // それを除外していたのが同じ系統の最後の入口で、他の入口を塞いだ修正が、自分のコメントではすべての答えを
      // 扱っていると主張しながら開けたままにしていた。
      // それらの綴りを除外すると、そうしたドライバの `diff.<name>.binary` が畳み込みから漏れる — `git diff` は節を
      // 読めるハンクと "Binary files differ" の間で反転させるのに、同一性は変わらない。
      // 下の畳み込みはまず*設定*を問い合わせるので、その名前のドライバが無い普通の状態の答えは、調査 1 回のコストで
      // 何も畳み込まない。
      if (value.includes('\ufffd')) {
        // A driver NAME is bytes, and this stream was decoded: an invalid
        // byte folded to U+FFFD, so the config probe would ask for
        // `diff.<U+FFFD>.binary` (re-encoded as EF BF BD) and never match the
        // raw-byte key git itself matches. Nothing would fold, and flipping
        // that config would change the rendering with every identity
        // component standing still. The same discipline this module applies
        // to a decoded PATH: what cannot be named faithfully cannot be
        // certified.
        // Recorded, not written here: this loop appends one record at a
        // time, so writing UNHASHABLE now would have the path's later
        // `binary`/`text` records append onto it (`unhashable,binary=…`).
        //
        // 日本語
        // ドライバ*名*はバイト列で、このストリームはデコード済み: 不正なバイトは U+FFFD に潰れているので、設定の調査は
        // `diff.<U+FFFD>.binary`（EF BF BD として再エンコードされる）を問い合わせ、Git 自身が照合する生バイトのキーとは
        // 決して一致しない。何も畳み込まれず、その設定を反転させると、同一性のどの要素も変わらないまま描画が変わる。
        // デコードされた*パス*にこのモジュールが適用するのと同じ規律: 忠実に名前を付けられないものは保証できない。
        // ここでは書き込まず記録だけする: このループはレコードを 1 つずつ追記するので、今 UNHASHABLE を書くと、
        // そのパスの後続の `binary`/`text` レコードがその後ろに追記されてしまう（`unhashable,binary=…`）。
        undecodableDriver.add(path);
        // …and it is NOT recorded as a driver: probing
        // `diff.<U+FFFD>.binary` spawns a `git config` that cannot match,
        // and leaving the path in the map would let the fold below append
        // onto the UNHASHABLE this earns it.
        // 日本語: …そしてドライバとしても記録*しない*: `diff.<U+FFFD>.binary` を調べると一致し得ない `git config` を
        // 起動することになり、パスをマップに残すと、下の畳み込みがこれで得た UNHASHABLE の後ろに追記してしまう。
        continue;
      }
      if (value === 'set' || value === 'unset') {
        // `check-attr` answers an attribute STATE and a VALUE assignment that
        // spells a state name byte-identically, and `git diff` renders them
        // differently: `*.dat -diff` and `*.dat diff=unset` both answer
        // `diff: unset`, but the state renders "Binary files … differ" while
        // the driver named `unset` renders readable hunks (probed, git
        // 2.39.5 — no config involved at all). The `set` pair is the same
        // conflation one config away: plain `diff` and `diff=set` both answer
        // `set`, and a `diff.set.binary=true` flips ONLY the driver's
        // rendering — the config fold below appends the setting to BOTH
        // identities (each answers `set`, each probes the same config key),
        // so it cannot split the pair. What this stream cannot name
        // faithfully cannot be certified — the whole identity takes
        // UNHASHABLE, the module's standard for a rendering it cannot
        // capture, and the path re-reviews every round instead.
        // `unspecified` stays foldable on purpose: it is the answer for every
        // path no attributes rule mentions, and an UNHASHABLE there would
        // re-review every unattributed file in the tree every round — the
        // anchor's whole payoff, spent on a driver that could only be named
        // `unspecified` on purpose.
        // Not recorded as a driver either, the undecodable case's reason:
        // the fold must not append onto the UNHASHABLE this earns it.
        //
        // 日本語
        // `check-attr` は属性の*状態*と、状態名と同じ綴りの*値*の代入を、バイト単位で同一に答えるが、`git diff` は
        // 両者を異なって描画する: `*.dat -diff` と `*.dat diff=unset` はどちらも `diff: unset` と答えるが、状態のほうは
        // "Binary files … differ" と描画し、`unset` という名前のドライバは読めるハンクを描画する（git 2.39.5 で調査、
        // 設定は一切関与しない）。`set` の組も設定 1 つ分離れた同じ混同: 素の `diff` と `diff=set` はどちらも `set` と答え、
        // `diff.set.binary=true` はドライバの描画*だけ*を反転させる — 下の設定の畳み込みは*両方*の同一性に設定を追記する
        // （どちらも `set` と答え、同じ設定キーを調べる）ので、この組を分けられない。このストリームが忠実に名前を
        // 付けられないものは保証できない — 同一性全体を UNHASHABLE（取得できない描画に対するモジュールの基準）にし、
        // そのパスは代わりに毎ラウンド再レビューされる。
        // `unspecified` はあえて畳み込み可能なままにする: これはどの属性規則にも言及されないすべてのパスの答えであり、
        // そこを UNHASHABLE にすると、属性の無いツリー内の全ファイルを毎ラウンド再レビューすることになる — 意図的に
        // `unspecified` と名付けるしかないドライバのために、アンカーの利点をすべて使い果たしてしまう。
        // ドライバとしても記録しない（デコード不能な場合と同じ理由）: 畳み込みがこれで得た UNHASHABLE の後ろに追記してはならない。
        ambiguousDiff.add(path);
        continue;
      }
      drivers.add(value);
      diffDriverByPath[path] = value;
    }
    out[path] =
      out[path] === undefined
        ? `${attr}=${value}`
        : `${out[path]},${attr}=${value}`;
  }
  // Applied after the stream, so no later record for the same path can
  // append onto it.
  // 日本語: ストリームの処理後に適用するので、同じパスの後続レコードがその後ろに追記されることはない。
  for (const path of undecodableDriver) out[path] = UNHASHABLE;
  for (const path of ambiguousDiff) out[path] = UNHASHABLE;
  // `diff=<driver>` names a driver whose behaviour lives in git CONFIG, not
  // in any attributes file — and `diff.<driver>.binary` flips a section
  // between readable hunks and "Binary files … differ" with the attribute
  // value, the mode and the blob all standing still. `check-attr` reports the
  // NAME; the config is a second question, and only for the paths that name
  // one. (`textconv` is the driver's other rendering knob and is neutralised
  // by the pinned `--no-textconv`; unpinning that flag means adding it here.)
  //
  // 日本語
  // `diff=<driver>` は、どの属性ファイルでもなく Git の*設定*に振る舞いが定義されたドライバを指す — そして
  // `diff.<driver>.binary` は、属性値もモードも blob も変わらないまま、節を読めるハンクと "Binary files … differ" の
  // 間で反転させる。`check-attr` が報告するのは*名前*であり、設定は別の問いで、名前を挙げたパスについてだけ問う。
  // （`textconv` はドライバのもう 1 つの描画のつまみで、固定の `--no-textconv` で無効化している。そのフラグの固定を
  // 外すなら、ここに追加すること。）
  for (const driver of drivers) {
    const binary = gitOpt(
      '-C',
      repoRoot === '' ? '.' : repoRoot,
      'config',
      '--get',
      `diff.${driver}.binary`,
    );
    if (binary === null) continue;
    if (driver === 'unspecified') {
      // `check-attr` answers `diff=unspecified` byte-identically for the
      // no-rule state AND an explicit `diff=unspecified` value, and the two
      // render differently exactly when THIS config key exists (the driver
      // named `unspecified` goes binary; the no-rule state stays readable —
      // probed, git 2.47.3). The fold cannot split what the stream spells
      // alike, so with the config present the whole dimension is ambiguous
      // for every path that answered it: UNHASHABLE, the module's standard
      // for a rendering it cannot certify. Without the config — every
      // ordinary repo — nothing changes and `unspecified` stays foldable,
      // for the reason the state-vs-value gate above records.
      //
      // 日本語
      // `check-attr` は、規則なしの状態と明示的な `diff=unspecified` の値の両方に `diff=unspecified` とバイト単位で同一に
      // 答え、両者はまさに*この*設定キーが存在するときに異なって描画される（`unspecified` という名前のドライバは
      // バイナリになり、規則なしの状態は読めるまま — git 2.47.3 で調査）。ストリームが同じ綴りで表すものを畳み込みでは
      // 分けられないので、設定がある場合は、それに答えたすべてのパスでこの次元全体が曖昧になる: 保証できない描画に
      // 対するモジュールの基準である UNHASHABLE にする。設定が無ければ（普通のリポジトリはすべてそう）何も変わらず、
      // `unspecified` は上の「状態対値」の関門に記した理由で畳み込み可能なまま。
      for (const path of Object.keys(out)) {
        if (diffDriverByPath[path] === driver) out[path] = UNHASHABLE;
      }
      continue;
    }
    for (const [path, attrs] of Object.entries(out)) {
      if (diffDriverByPath[path] === driver) {
        out[path] = `${attrs},${driver}.binary=${binary}`;
      }
    }
  }
  return out;
}

/**
 * Per-file identities at a REVISION, in the exact format `hashWorktreeFiles`
 * computes for the worktree — so a file a cached round reviewed WITHOUT
 * hashing it can still be dated. The live shape is the no-diff whole-file
 * review: the capture hashed no plan paths and Step 8 promoted an empty
 * files map, but a no-diff capture means the bytes the round read WERE the
 * cached HEAD's own bytes for the file.
 *
 * A path the tree does not name comes back absent, never an identity: the
 * caller's `movedSince` comparison reads absent-on-one-side as a move.
 * Gitlinks, trees, and names that did not survive the decode take
 * UNHASHABLE exactly as the worktree hasher does, and the same rendering
 * suffix joins the same way — byte equality under an attribute flip is NOT
 * an identical change, so the two formats must agree on it too. An
 * unreadable revision dates nothing.
 *
 * 日本語
 * あるリビジョンにおけるファイルごとの同一性を、`hashWorktreeFiles` がワークツリーに対して計算するのとまったく同じ
 * 形式で返す — キャッシュ済みのラウンドがハッシュ*せずに*レビューしたファイルでも日付を付けられるようにするため。
 * 実際に起きる形は「差分なしのファイル全体レビュー」: 取得処理は計画上のパスを 1 つもハッシュせず、Step 8 は空の
 * files マップを昇格したが、差分なしの取得とは、そのラウンドが読んだバイトがキャッシュされた HEAD 自身のそのファイルの
 * バイト*だった*ことを意味する。
 *
 * ツリーが名前を挙げないパスは、同一性ではなく「存在しない」として返る: 呼び出し側の `movedSince` の比較は、
 * 片側だけに無いことを「動いた」と読む。gitlink、ツリー、デコードを生き延びなかった名前は、ワークツリー側の
 * ハッシュ処理とまったく同じく UNHASHABLE になり、同じ描画属性の接尾辞が同じように付く — 属性が反転すれば
 * バイトが同じでも同一の変更ではないので、2 つの形式はこの点でも一致しなければならない。読めないリビジョンは
 * 何の日付も付けない。
 */
export function revisionIdentities(
  repoRoot: string,
  headSha: string | null,
  paths: readonly string[],
): Record<string, string> {
  // Null prototype: the `__proto__`-as-a-filename discipline of
  // `hashWorktreeFiles` — a revision can name one too.
  // 日本語: null プロトタイプ: `hashWorktreeFiles` の「ファイル名としての `__proto__`」の規律 — リビジョンもそういう名前を持ち得る。
  const out: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  if (headSha === null || paths.length === 0) return out;
  let raw: Buffer;
  try {
    // LITERAL_PATHSPECS like every sibling pathspec-taking call: the paths
    // come from the model-written ledger, an untrusted-input boundary, and a
    // name beginning `:(` is pathspec magic — one such path fatals the WHOLE
    // batch, and the catch would read every sibling in it as undatable too.
    // 日本語: 他の pathspec を取る呼び出しと同様に LITERAL_PATHSPECS を付ける: パスはモデルが書いた台帳（信頼できない
    // 入力の境界）から来て、`:(` で始まる名前は pathspec マジック — そうしたパスが 1 つあるとバッチ*全体*が致命的エラーになり、
    // catch はその中の兄弟すべても日付を付けられないものとして読んでしまう。
    raw = gitRaw(
      '-C',
      repoRoot,
      LITERAL_PATHSPECS,
      'ls-tree',
      '-z',
      headSha,
      '--',
      ...paths,
    );
  } catch {
    return out;
  }
  const regular: string[] = [];
  for (const record of raw.toString('utf8').split('\0')) {
    if (record === '') continue;
    // `<mode> SP <type> SP <oid> TAB <path>`: the path is everything after
    // the FIRST tab, so a name holding further tabs survives; `-z` disables
    // C-quoting, so the NUL-separated records carry raw bytes.
    // 日本語: `<mode> SP <type> SP <oid> TAB <path>`: パスは*最初の*タブより後ろのすべてなので、さらにタブを含む名前も
    // 生き残る。`-z` は C 形式のクォートを無効にするので、NUL 区切りのレコードは生のバイトを運ぶ。
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const path = record.slice(tab + 1);
    if (path === '') continue;
    if (path.includes('\ufffd')) {
      out[path] = UNHASHABLE;
      continue;
    }
    const meta = record.slice(0, tab).split(' ') as Array<string | undefined>;
    const [mode, type, oid] = meta;
    if (mode === undefined || type === undefined || oid === undefined) {
      out[path] = UNHASHABLE;
      continue;
    }
    if (type === 'blob' && (mode === '100644' || mode === '100755')) {
      out[path] = `${mode}:${oid}`;
      regular.push(path);
    } else if (type === 'blob' && mode === '120000') {
      // A symlink's identity is its stored blob — the link text's bytes —
      // with no rendering suffix: the worktree hasher's exact shape.
      // 日本語: シンボリックリンクの同一性は保存された blob（リンク文字列のバイト）で、描画属性の接尾辞は付けない:
      // ワークツリー側のハッシュ処理とまったく同じ形。
      out[path] = `120000:${oid}`;
    } else if (type === 'commit') {
      // A gitlink's identity at a revision is the recorded pointer — the
      // same `160000:<oid>` shape the worktree hasher answers for a clean,
      // readable submodule, so the two sides compare instead of holding an
      // UNHASHABLE that never equals itself (R22-1).
      // 日本語: リビジョンにおける gitlink の同一性は記録されたポインタ — ワークツリー側のハッシュ処理がクリーンで
      // 読めるサブモジュールに答えるのと同じ `160000:<oid>` の形なので、自分自身と等しくならない UNHASHABLE を
      // 持つ代わりに、両側を比較できる（R22-1）。
      out[path] = `160000:${oid}`;
    } else {
      // Trees and any other shape: not capturable.
      // ツリーやその他の形: 取得できない。
      out[path] = UNHASHABLE;
    }
  }
  const attrs = renderingAttributes(repoRoot, regular);
  for (const p of regular) {
    if (out[p] === UNHASHABLE) continue;
    const a = attrs[p];
    out[p] =
      a === undefined || a === UNHASHABLE ? UNHASHABLE : `${out[p]}:${a}`;
  }
  return out;
}

/**
 * A submodule gitlink's worktree identity: `160000:<oid>` when the pointer
 * is measurable and the submodule's content is CLEAN, UNHASHABLE otherwise.
 *
 * The oid alone would compare equal across an internal edit (`git diff`
 * renders that as `<oid>-dirty` — a change this identity must not hold
 * still through), so cleanliness is part of measurability: a dirty
 * submodule re-reviews every round, the affordable direction, exactly as
 * an unreadable one does.
 *
 * 日本語
 * サブモジュールの gitlink のワークツリー上の同一性: ポインタが測定でき、かつサブモジュールの内容が*クリーン*なら
 * `160000:<oid>`、そうでなければ UNHASHABLE。
 *
 * oid だけだと内部の編集をまたいでも等しいと比較されてしまう（`git diff` はそれを `<oid>-dirty` と描画する —
 * この同一性が変わらないままでいてはならない変更）ので、クリーンであることも測定可能性の一部: 汚れた
 * サブモジュールは、読めないものとまったく同じく、毎ラウンド再レビューされる（許容できる方向）。
 */
function gitlinkIdentity(repoRoot: string, path: string): string {
  const sub = join(repoRoot, path);
  const oid = gitOpt('-C', sub, 'rev-parse', 'HEAD');
  if (oid === null || oid === '') return UNHASHABLE;
  try {
    const status = gitRaw('-C', sub, 'status', '--porcelain');
    if (status.length !== 0) return UNHASHABLE;
  } catch {
    return UNHASHABLE;
  }
  // `status --porcelain` HONOURS visibility bits set inside the submodule —
  // an assume-unchanged internal edit reads clean (probed, git 2.43) — and
  // the top-level oracle enumerates only the superproject's index, so
  // cleanliness must ask the submodule's own bits too or the identity holds
  // still over bytes no round can see (the fix-induced half of R22-1). The
  // same oracle, one level down; a nested submodule's own interior is that
  // submodule's dirt in THIS status once its pointer moves, and its bits
  // one level deeper repeat this check when its gitlink is measured.
  //
  // 日本語
  // `status --porcelain` はサブモジュール内部で設定された可視性ビットに*従う* — assume-unchanged の内部編集は
  // クリーンと読まれる（git 2.43 で調査）— うえ、最上位の判定はスーパープロジェクトのインデックスしか列挙しないので、
  // クリーンさの判定はサブモジュール自身のビットも問わなければ、どのラウンドも見られないバイトの上で同一性が
  // 変わらないままになる（R22-1 のうち修正が引き起こした半分）。同じ判定を 1 階層下で行う。入れ子のサブモジュール自身の
  // 内部は、そのポインタが動けば*この* status でのそのサブモジュールの汚れになり、さらに 1 階層下のビットは、
  // その gitlink を測定するときにこのチェックが繰り返す。
  const bits = invisibleTrackedPaths(sub);
  return bits !== null && bits.length === 0 ? `160000:${oid}` : UNHASHABLE;
}

/**
 * The tracked paths `git diff` is BLIND to — the ones carrying an
 * `--assume-unchanged` bit (lowercase tags) or `--skip-worktree` (`S`) in
 * `git ls-files -v` — or null when the enumeration itself failed.
 *
 * A decided stop is a claim that nothing in the tree needs review, and
 * `git diff HEAD` honours those bits: an edit on a marked path shows no
 * section, no hash moves, and every comparison a stop keys on stands still
 * while the bytes were read by no round. The defence therefore asks for the
 * BITS themselves rather than any edit — whether the hidden bytes diverge
 * is exactly what the capture cannot tell, and over-review is the
 * affordable direction. The same oracle, fail-closed the same way, guards
 * the PR flow's clean-tree claim (`worktree.ts`).
 *
 * 日本語
 * `git diff` が*見えない*追跡済みパス — `git ls-files -v` で `--assume-unchanged` ビット（小文字のタグ）か
 * `--skip-worktree`（`S`）を持つもの — を返す。列挙自体が失敗したら null。
 *
 * 停止の決定は「ツリー内にレビューが必要なものは何も無い」という主張であり、`git diff HEAD` はそれらのビットに従う:
 * 印の付いたパスの編集は節を出さず、ハッシュも動かず、停止が依存するあらゆる比較が変わらないまま、そのバイトは
 * どのラウンドにも読まれない。そこで防御は、編集ではなく*ビット*そのものを問う — 隠れたバイトが食い違うかどうかは
 * まさに取得処理が判断できないことであり、過剰レビューは許容できる方向。同じ判定が、同じように失敗側に倒して、
 * PR フローの「ツリーはクリーン」という主張も守っている（`worktree.ts`）。
 */
export function invisibleTrackedPaths(repoRoot: string): string[] | null {
  let raw: Buffer;
  try {
    raw = gitRaw('-C', repoRoot, 'ls-files', '-v', '-z');
  } catch {
    // Unmeasured is uncertifiable, exactly like a listed bit.
    // 測定できないものは保証できない。ビットが挙がった場合とまったく同じ扱い。
    return null;
  }
  const tagged: string[] = [];
  for (const rec of raw.toString('utf8').split('\0')) {
    // `<tag> <path>` records: lowercase tags are the assume-unchanged
    // family (and the COMBINED bits render lowercase `s`), `S` is
    // skip-worktree alone; every other tag leaves the path visible.
    // 日本語: `<tag> <path>` のレコード: 小文字のタグは assume-unchanged の系統（ビットの*組み合わせ*も小文字の `s` で
    // 描画される）、`S` は skip-worktree のみ。他のタグならパスは見える。
    // 【補足】rec.slice(2) でタグ 1 文字と空白を除いたパス部分を取り出している。
    if (/^[a-zS]/.test(rec)) tagged.push(rec.slice(2));
  }
  if (tagged.length === 0) return tagged;
  // Sparse-checkout manages visibility bits itself: every out-of-cone
  // tracked path is S-tagged BY DESIGN and absent from the worktree (and an
  // out-of-cone path that ALSO carries assume-unchanged renders `s`), so
  // counting them wedged every sparse repo for ever — candidate withheld,
  // all three decided stops failing their conjuncts on a clean materialized
  // tree. An absent out-of-cone path holds no file to hide an edit in.
  //
  // The exemption asks GIT which paths its rules cover, at every step where
  // a hand re-derivation went wrong in a review round:
  // - the flag reads `--worktree --type=bool`, because `--get` alone echoes
  //   the stored spelling (`yes`/`on`/`1` all failed a `=== 'true'`) and a
  //   GLOBAL `core.sparseCheckout = true` inherited through HOME must not
  //   turn the exemption on for a repo that is not sparse (R18-2);
  // - membership comes from `git sparse-checkout check-rules`, not from the
  //   bit or the tag's case: git versions differ on whether a MANUAL
  //   `--skip-worktree` survives inside a cone (2.43 keeps it, 2.47
  //   re-clears it), so "absent + S" is not "out of cone" (R18-3), and the
  //   combined-bit `s` spelling is (R18-4);
  // - only an ABSENT path can be exempt — an in-rules path absent with a
  //   bit set is a deletion the bit hides, and a PRESENT out-of-rules path
  //   can hold a hidden edit, so both keep flagging.
  // A failed check-rules (an older git without the subcommand) exempts
  // nothing: fail closed, at the cost of the pre-exemption wedge on that
  // git, never a certification.
  //
  // 日本語
  // スパースチェックアウトは可視性ビットを自分で管理する: 範囲（cone）外の追跡済みパスは*設計上*すべて S タグ付きで
  // ワークツリーに存在しない（さらに assume-unchanged も持つ範囲外のパスは `s` と描画される）ので、それらを数えると
  // あらゆるスパースリポジトリが永遠に詰まった — 候補は保留され、クリーンな実体化済みツリーでも 3 つの決定済み停止すべてが
  // 条件を満たせなかった。存在しない範囲外のパスには、編集を隠すファイルが無い。
  //
  // 免除の判定は、レビューのラウンドで手作業の再導出が間違えたすべての段階で、どのパスが規則に含まれるかを*Git に*尋ねる:
  // - フラグは `--worktree --type=bool` で読む。`--get` だけでは保存された綴りをそのまま返し（`yes`/`on`/`1` はすべて
  //   `=== 'true'` に失敗した）、HOME 経由で継承された*グローバル*の `core.sparseCheckout = true` が、スパースでない
  //   リポジトリで免除を有効にしてはならないため（R18-2）。
  // - 規則に含まれるかはビットやタグの大文字・小文字ではなく `git sparse-checkout check-rules` から得る: 手動の
  //   `--skip-worktree` が範囲内で残るかは Git のバージョンで異なる（2.43 は残し、2.47 は消し直す）ので、
  //   「存在しない + S」は「範囲外」ではなく（R18-3）、ビット組み合わせの `s` の綴りもそう（R18-4）。
  // - 免除できるのは*存在しない*パスだけ — 規則内でビット付きのまま存在しないパスはビットが隠している削除であり、
  //   規則外で*存在する*パスは隠れた編集を持ち得るので、どちらもフラグを立て続ける。
  // check-rules が失敗した場合（そのサブコマンドの無い古い Git）は何も免除しない: 失敗側に倒し、その Git では
  // 免除導入前の詰まりのコストを払うが、決して誤った保証はしない。
  const sparse =
    gitOpt(
      '-C',
      repoRoot,
      'config',
      '--worktree',
      '--type=bool',
      '--get',
      'core.sparseCheckout',
    ) === 'true';
  if (!sparse) return tagged;
  // One memo for this one enumeration: the flagged paths share long missing
  // ancestor chains (the sparse shape), and sharing the probe results keeps
  // the walk to one probe per ancestor instead of one per path times depth
  // (R1-6; see the walk in isPathProvablyAbsent).
  // 日本語: この 1 回の列挙用のメモ 1 つ: フラグ付きのパスは長い欠けた祖先の連鎖を共有する（スパースの形）ので、
  // 調査結果を共有すれば、たどりは（パスごと × 深さ）ではなく祖先ごとに 1 回の調査で済む（R1-6。isPathProvablyAbsent の
  // たどり処理を参照）。
  const ancestorProbes = new Map<string, boolean>();
  const absent = new Set(
    tagged.filter((p) => {
      // A name that did not survive the decode cannot be measured OR fed to
      // check-rules faithfully (the re-encoded U+FFFD spelling matches
      // nothing git knows) — the same discipline `hashWorktreeFiles` and
      // `revisionIdentities` apply to undecodable paths. Never exempt it:
      // it stays flagged (R19-1).
      // 日本語: デコードを生き延びなかった名前は、測定することも check-rules に忠実に渡すこともできない（再エンコードした
      // U+FFFD の綴りは Git の知るどれとも一致しない）— `hashWorktreeFiles` と `revisionIdentities` がデコード不能なパスに
      // 適用するのと同じ規律。決して免除しない: フラグ付きのまま（R19-1）。
      if (p.includes('\ufffd')) return false;
      // Only ENOENT-proven absence may exempt (R19-2): every unmeasurable
      // shape the helper refuses stays flagged, never certified.
      // 日本語: 免除できるのは ENOENT で証明された不在だけ（R19-2）: ヘルパーが拒否する測定不能な形はすべてフラグ付きのままで、決して保証しない。
      return isPathProvablyAbsent(repoRoot, p, ancestorProbes);
    }),
  );
  if (absent.size === 0) return tagged;
  let inRules: Set<string>;
  try {
    const out = gitWithInputRaw(
      Buffer.from([...absent].map((p) => `${p}\0`).join(''), 'utf8'),
      ['-C', repoRoot, 'sparse-checkout', 'check-rules', '-z'],
    );
    inRules = new Set(out.split('\0').filter((p) => p !== ''));
  } catch {
    return tagged;
  }
  // 【補足】最終結果: 「存在せず、かつスパース規則の範囲外」のパスだけを除いたものを返す。
  return tagged.filter((p) => !(absent.has(p) && !inRules.has(p)));
}

/** One id for the whole state: order-independent, HEAD included. （状態全体の ID を 1 つ。順序に依存せず、HEAD も含む。） */
export function stateIdOf(
  headSha: string | null,
  files: Record<string, string>,
): string {
  const h = createHash('sha256');
  h.update(headSha ?? 'unborn');
  // 【補足】キーをソートしてからハッシュに入れるので、オブジェクトのキー順序が違っても同じ ID になる。
  for (const path of Object.keys(files).sort()) {
    // NUL-separated fields: no path or blob id contains one, so adjacent
    // entries cannot collide by concatenation.
    // 日本語: NUL 区切りのフィールド: パスにも blob ID にも NUL は含まれないので、隣り合うエントリが連結によって衝突することはない。
    h.update(`\0${path}\0${files[path]}`);
  }
  return h.digest('hex');
}

/**
 * Parse a local review cache, fail-quiet. The file is model-written under
 * Step 8's prose rules, so every field is re-validated: a malformed cache
 * degrades to "no anchor" — a full capture — never to a throw and never to a
 * skip.
 *
 * 日本語
 * ローカルのレビューキャッシュを解析する（失敗しても静かに扱う）。このファイルは Step 8 の文章規則に従ってモデルが
 * 書くので、すべてのフィールドを検証し直す: 壊れたキャッシュは「アンカーなし」（全体取得）に劣化し、例外にも
 * スキップにも決してならない。
 */
export function readLocalCache(path: string): LocalReviewCache | null {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    return null;
  }
  return readLocalCacheFromBytes(bytes);
}

/**
 * The parse half of `readLocalCache`, over bytes already in hand — for the
 * caller that must make its decision AND its stamp projections of ONE read
 * (`capture-local`'s stop path: a ledger edit landing between a decision
 * read and a second stamp read would be baked into the stamp and invisible
 * to the compose fence).
 *
 * 日本語
 * `readLocalCache` の解析部分で、既に手元にあるバイト列に対して行う — 1 回の読み取りから判定とスタンプ用の投影の
 * *両方*を作らなければならない呼び出し側のため（`capture-local` の停止経路: 判定のための読み取りと 2 回目の
 * スタンプ用の読み取りの間に台帳の編集が入ると、それがスタンプに焼き込まれ、compose 側の防御（fence）から見えなくなる）。
 */
export function readLocalCacheFromBytes(
  bytes: Buffer,
): LocalReviewCache | null {
  let raw: unknown;
  try {
    raw = JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
  // 【補足】JSON.parse の結果は unknown 型。`as { ... }` で各フィールドを unknown のまま取り出せる形に見せ、
  // 下で typeof による実行時検査（型ガード）を行う。TypeScript の型は実行時には消えるため、外部データは必ずこうして検証する。
  const c = raw as {
    v?: unknown;
    target?: unknown;
    source?: unknown;
    untracked?: unknown;
    headSha?: unknown;
    files?: unknown;
    stateId?: unknown;
    lastModelId?: unknown;
  };
  if (
    !c ||
    c.v !== 1 ||
    typeof c.target !== 'string' ||
    (c.headSha !== null && typeof c.headSha !== 'string') ||
    typeof c.stateId !== 'string' ||
    typeof c.files !== 'object' ||
    c.files === null ||
    // `typeof [] === 'object'`: an array-shaped files map would pass with
    // index-string keys and silently mark every real path changed instead
    // of taking the loud refusal this validator promises.
    // 日本語: `typeof [] === 'object'`: 配列の形をした files マップは、インデックス文字列のキーで通過してしまい、
    // この検証器が約束する明確な拒否ではなく、すべての実在パスを黙って「変更あり」にしてしまう。
    Array.isArray(c.files)
  ) {
    return null;
  }
  // Null prototype for the same `__proto__`-as-a-filename reason as
  // `hashWorktreeFiles` — JSON.parse already made the keys own properties;
  // keep them own properties here too.
  // 日本語: `hashWorktreeFiles` と同じ「ファイル名としての `__proto__`」の理由で null プロトタイプにする — JSON.parse は
  // キーを既に自前のプロパティにしているので、ここでも自前のプロパティのまま保つ。
  const files: Record<string, string> = Object.create(null) as Record<
    string,
    string
  >;
  for (const [k, v] of Object.entries(c.files as Record<string, unknown>)) {
    if (typeof v !== 'string') return null;
    files[k] = v;
  }
  return {
    v: 1,
    target: c.target,
    headSha: c.headSha as string | null,
    files,
    stateId: c.stateId,
    // 【補足】`...(cond ? { k: v } : {})` は、条件を満たすときだけプロパティを追加するスプレッド構文の定石。
    ...(typeof c.lastModelId === 'string'
      ? { lastModelId: c.lastModelId }
      : {}),
    // Carried through, because the target token it sits beside is not
    // injective and the gate compares this instead. Absent stays absent: a
    // cache from before the field reads as a mismatch against a file review,
    // which costs one full round.
    // 日本語: そのまま引き継ぐ。横にある target トークンは単射ではなく、関門は代わりにこれを比較するため。
    // 存在しないものは存在しないまま: このフィールド以前のキャッシュはファイルレビューに対して不一致と読まれ、
    // 1 回の全体ラウンドのコストになるだけ。
    ...(typeof c.source === 'string' ? { source: c.source } : {}),
    ...(typeof c.untracked === 'boolean' ? { untracked: c.untracked } : {}),
  };
}

/**
 * The paths whose content differs between the cached state and now — added,
 * removed, and modified alike. Symmetric difference over the two key sets
 * with value comparison on the intersection.
 *
 * Callers that need to know whether anything genuinely MOVED must use
 * `movedSince` instead: a path this returns may be here only because it could
 * not be hashed, which is a reason to review it every round and not a reason
 * to believe the tree changed.
 *
 * 日本語
 * キャッシュされた状態と現在とで内容が異なるパス — 追加・削除・変更をすべて含む。2 つのキー集合の対称差に、
 * 共通部分での値の比較を加えたもの。
 *
 * 何かが本当に*動いた*かを知る必要がある呼び出し側は、代わりに `movedSince` を使うこと: これが返すパスは、
 * ハッシュできなかったという理由だけで含まれている可能性があり、それは毎ラウンドレビューする理由であって、
 * ツリーが変わったと信じる理由ではない。
 */
export function changedSince(
  cached: Record<string, string>,
  current: Record<string, string>,
): string[] {
  // `Object.hasOwn`, never `in` or bare reads: both maps can be JSON-parsed
  // or model-written, and a path named after any Object.prototype member
  // (`toString`, `constructor`) must behave as an ordinary key.
  // 日本語: `in` や素の読み出しではなく、必ず `Object.hasOwn` を使う: どちらのマップも JSON 解析されたものか
  // モデルが書いたもので、Object.prototype のメンバー名（`toString`、`constructor`）を持つパスも普通のキーとして
  // 振る舞わなければならない。
  const eq = (a: string | undefined, b: string | undefined): boolean =>
    a !== undefined &&
    a === b &&
    // UNHASHABLE never equals — not even itself. It marks state that could
    // not be captured, and "could not capture it twice" is not "unchanged".
    // 日本語: UNHASHABLE は決して等しくならない — 自分自身とさえ。取得できなかった状態を表し、「2 回とも取得できなかった」は「変更なし」ではない。
    a !== UNHASHABLE;
  const out: string[] = [];
  for (const path of Object.keys(current)) {
    const cachedId = Object.hasOwn(cached, path) ? cached[path] : undefined;
    if (!eq(cachedId, current[path])) out.push(path);
  }
  for (const path of Object.keys(cached)) {
    if (!Object.hasOwn(current, path)) out.push(path);
  }
  return out;
}

/**
 * The paths that genuinely MOVED — `changedSince` minus the ones that are in
 * it only because neither side could be hashed.
 *
 * `UNHASHABLE` never equals itself, deliberately: state that could not be
 * captured must be re-reviewed every round rather than certified. But that
 * makes it permanently present in `changedSince`, and a round that keyed its
 * "nothing changed, stop" decision on that list could never reach it. Any
 * pending deletion of a tracked file hashes this way, so the local
 * review-fix loop could not converge for a change set containing one: round
 * N+1 re-hashed the same section to `UNHASHABLE`, announced "1 changed
 * file(s)" over a byte-identical diff, re-sliced it into scope, and re-armed
 * itself for round N+2 — until HEAD moved.
 *
 * Both facts are needed and they are not the same fact. The scope keeps using
 * `changedSince` (over-reviewing an unhashable path is the safe direction);
 * the stop, and anything a human reads as "what changed", uses this.
 *
 * 日本語
 * 本当に*動いた*パス — `changedSince` から、どちらの側もハッシュできなかったというだけで含まれているものを除いたもの。
 *
 * `UNHASHABLE` は意図的に自分自身と等しくならない: 取得できなかった状態は保証せず毎ラウンド再レビューすべきだから。
 * しかしそのため `changedSince` には常に含まれ、「何も変わっていないので停止」の判定をその一覧に依存させたラウンドは
 * 決して停止に到達できない。追跡済みファイルの削除が保留中だとこのようにハッシュされるので、ローカルのレビュー修正
 * ループは、それを含む変更セットでは収束できなかった: ラウンド N+1 は同じ節を `UNHASHABLE` に再ハッシュし、
 * バイト単位で同一の差分について「1 個のファイルが変更」と告げ、それを対象に切り出し直し、ラウンド N+2 に向けて
 * 自分を再び準備した — HEAD が動くまで。
 *
 * 両方の事実が必要で、それらは同じ事実ではない。対象範囲は引き続き `changedSince` を使い（ハッシュできないパスの
 * 過剰レビューは安全な方向）、停止判定と、人が「何が変わったか」として読むものはこちらを使う。
 */
export function movedSince(
  cached: Record<string, string>,
  current: Record<string, string>,
): string[] {
  return changedSince(cached, current).filter((path) => {
    const before = Object.hasOwn(cached, path) ? cached[path] : undefined;
    const after = Object.hasOwn(current, path) ? current[path] : undefined;
    // Unhashable on BOTH sides is "still unreadable", not "changed". Either
    // side merely absent IS a move — the path entered or left the capture.
    // 日本語: 両側で UNHASHABLE なのは「変更」ではなく「依然として読めない」。どちらか一方が単に存在しないのは
    // 移動*である* — パスが取得対象に入った、または出た。
    return !(before === UNHASHABLE && after === UNHASHABLE);
  });
}
