/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The flags every /review diff capture pins, in one place.
//
// Two capture paths produce the diff the whole review reads: `fetch-pr` (a PR's
// merge-base..head) and `capture-local` (the working tree). They must pin the
// same knobs, because the parser downstream is the same and a diff that parses
// under one and not the other is a coverage hole nobody sees — `plan-diff`
// would simply report fewer chunks. Keeping the list in two places invites
// exactly that drift, so it lives here.
//
// 日本語
// /review のすべての差分取得（diff capture）が固定するフラグを、1 か所にまとめたもの。
//
// レビュー全体が読む差分を作る取得経路は 2 つある: `fetch-pr`（PR のマージベースから head
// まで）と `capture-local`（作業ツリー）。両者は同じ設定項目（knob）を固定しなければならない。
// 後段のパーサーは共通なので、片方でだけ解析できる差分は誰にも見えない網羅の穴になる —
// `plan-diff` が単に少ないチャンク数を報告するだけだからである。一覧を 2 か所に置くと
// まさにそのずれを招くので、ここに置く。

// 【補足】このファイルの役割: git diff を実行する際に付ける固定オプション（-c 設定と CLI フラグ）、
// 空の側を表す NULL_DEVICE、pathspec をリテラル扱いにする LITERAL_PATHSPECS を定義する。
// 利用側（いずれも packages/cli/src/commands/review/ 配下）: lib/local-diff.ts（作業ツリーの
// 差分取得。capture-local.ts はこれ経由で使う）、fetch-pr.ts、lib/platform/aone.ts、
// lib/file-verdicts.ts、lib/local-anchor.ts。ユーザーの ~/.gitconfig 等の設定で差分の形が
// 変わると lib/diff-plan.ts の parseDiff() が正しく解析できないため、ここで設定を上書きする。

/**
 * Config overrides that have no command-line equivalent.
 *
 * `diff.suppressBlankEmpty`: with it set, git prints a blank context line as a
 * physically empty record rather than a lone space, and the parser's new-side
 * cursor must know which it is getting.
 *
 * `core.quotePath=false`: git's DEFAULT is to C-style-quote any path with a
 * non-ASCII byte — `"docs/\\346\\236\\266\\346\\236\\204.md"`. Nothing
 * downstream is broken by that on its own; `parseDiff` unquotes, so the chunk
 * plan and the containment oracle name such a path correctly either way. The
 * pin is about there being ONE shape rather than two: it is the capture, not
 * each reader, that decides how a path is spelled, so a consumer that reads
 * the raw diff text — or a new one written against the unquoted form, which is
 * what every existing reader assumes — cannot be silently wrong for the subset
 * of repositories that have a non-ASCII filename.
 *
 * 日本語
 * コマンドラインオプションに相当するものがない設定の上書き（`-c` で渡す）。
 *
 * `diff.suppressBlankEmpty`: これが有効だと、git は文脈の空行を空白 1 文字ではなく
 * 物理的に空の行として出力する。パーサーの新しい側（new-side）の行カーソルは、どちらを
 * 受け取るのかを知っている必要がある。
 *
 * `core.quotePath=false`: git の既定は、非 ASCII バイトを含むパスを C 言語風に引用
 * （クォート）することである。それだけで下流が壊れるわけではない — `parseDiff` が引用を
 * 解除するので、チャンク計画と包含判定（containment oracle）はどちらの形でも正しくパスを
 * 示す。この固定の目的は、形を 2 つではなく 1 つにすることにある: パスの綴りを決めるのは
 * 各読み手ではなく取得側なので、生の差分テキストを読む利用者や、引用なしの形（既存の読み手は
 * すべてそれを前提にしている）を前提に新しく書かれる利用者が、非 ASCII ファイル名を持つ
 * リポジトリでだけ黙って誤動作することがなくなる。
 */
export const PINNED_DIFF_CONFIG: readonly string[] = [
  '-c',
  'diff.suppressBlankEmpty=false',
  '-c',
  'core.quotePath=false',
  // The HUNK SHAPE, which the flags above do not pin: `diff.algorithm` and
  // `diff.indentHeuristic` move where a hunk starts and ends with the blobs,
  // the mode and the attributes all standing still. Pinned to git's own
  // defaults so two checkouts render one diff the same way.
  //
  // These two are NOT the boundary of the per-file verdict identity, and
  // that identity is not a class to be closed one knob at a time. It
  // certifies CONTENT: the `<mode> <oid>` pair, plus the attributes that
  // decide whether the content is rendered at all (`binary`, `-diff`,
  // `text`, a driver's `binary`) — and the knobs that could HIDE content
  // from a reviewer are pinned by the flags below (`--no-ext-diff`,
  // `--no-textconv`, `--ignore-submodules=none`). Every remaining diff knob
  // — inter-hunk context, an order file, function-name headers, a
  // driver-scoped algorithm, the rename limit — changes how the same changed
  // lines are grouped, ordered or labelled, never which lines changed (a
  // rename the limit demotes to delete+add shows MORE of the file, and the
  // added side's absent base never transfers, per `changedPairs`).
  // Presentation is not certified, so it is not recorded.
  //
  // 日本語
  // 上記のフラグでは固定されないハンクの形（HUNK SHAPE）: blob・モード・属性がすべて同じでも、
  // `diff.algorithm` と `diff.indentHeuristic` によってハンクの開始・終了位置が動く。git 自身の
  // 既定値に固定し、2 つのチェックアウトが同じ差分を同じように表示するようにする。
  //
  // この 2 つは、ファイル単位の判定（per-file verdict）の同一性の境界ではない。また、その同一性は
  // 設定を 1 つずつ塞いでいくような種類のものでもない。同一性が保証するのは内容（CONTENT）で
  // ある: `<mode> <oid>` の組と、内容をそもそも表示するかを決める属性（`binary`、`-diff`、`text`、
  // ドライバーの `binary`）— そして内容をレビュアーから隠し得る設定は下のフラグ（`--no-ext-diff`、
  // `--no-textconv`、`--ignore-submodules=none`）で固定される。残りの差分設定 — ハンク間の文脈、
  // 順序ファイル（order file）、関数名の見出し、ドライバー単位のアルゴリズム、リネーム上限 — は、
  // 同じ変更行のまとめ方・順序・ラベルを変えるだけで、どの行が変わったかは変えない（上限によって
  // 削除+追加に格下げされたリネームはファイルを*より多く*見せ、`changedPairs` により追加側の
  // 存在しないベースから判定が引き継がれることはない）。表示形式は保証対象ではないので記録しない。
  '-c',
  'diff.algorithm=myers',
  '-c',
  'diff.indentHeuristic=true',
];

/**
 * Flags pinned against user config on every diff we parse.
 *
 * `color.diff=always` alone injects ANSI escapes that make every `diff --git`
 * line unrecognisable — the plan comes back with zero chunks and the review
 * reads nothing. `diff.external` and textconv filters emit output that is not a
 * unified diff at all. `diff.mnemonicPrefix` renames the `a/`/`b/` prefixes to
 * `i/`/`w/`, which `stripPrefix` does not know. `diff.context` changes how many
 * lines each hunk carries. `diff.renames=false` reports a move as delete + add.
 * `diff.relative` strips the repo prefix from every path when git runs from a
 * subdirectory. `diff.ignoreSubmodules=all` hides a changed gitlink entirely,
 * and `diff.submodule=log` replaces the whole section with prose.
 *
 * 日本語
 * 解析するすべての差分で、ユーザー設定に対して固定するフラグ。
 *
 * `color.diff=always` だけでも ANSI エスケープが入り、すべての `diff --git` 行が認識できなく
 * なる — 計画のチャンクがゼロになり、レビューは何も読まない。`diff.external` と textconv
 * フィルターは unified diff ですらない出力を出す。`diff.mnemonicPrefix` は `a/`/`b/` 接頭辞を
 * `stripPrefix` が知らない `i/`/`w/` に変える。`diff.context` は各ハンクの文脈行数を変える。
 * `diff.renames=false` は移動を削除+追加として報告する。`diff.relative` は git をサブ
 * ディレクトリで実行したとき全パスからリポジトリ側の接頭部分を取り除く。
 * `diff.ignoreSubmodules=all` は変更された gitlink を丸ごと隠し、`diff.submodule=log` は
 * その節全体を文章に置き換える。
 */
export const PINNED_DIFF_FLAGS: readonly string[] = [
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
  '--unified=3',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--find-renames',
  '--no-relative',
  '--ignore-submodules=none',
  '--submodule=short',
];

/**
 * The name git accepts for "the empty side" of a diff.
 *
 * `git diff --no-index -- <null> <file>` is how a file git does not track gets
 * rendered as a new file without writing to the index. Git special-cases both
 * spellings in `diff-no-index.c`'s `get_mode()` rather than stat-ing them, but
 * only `nul` is special-cased on native Windows — so pick by platform instead of
 * betting the Windows CI leg on which branch of that function is compiled in.
 *
 * 日本語
 * 差分の「空の側」として git が受け付ける名前。
 *
 * `git diff --no-index -- <null> <file>` は、git が追跡していないファイルを、インデックスに
 * 書き込まずに新規ファイルとして表示する方法である。git は `diff-no-index.c` の `get_mode()` で
 * 両方の綴りを stat せずに特別扱いするが、ネイティブ Windows で特別扱いされるのは `nul` だけ
 * — そこで、Windows の CI 実行がその関数のどの分岐でコンパイルされているかに賭けるのではなく、
 * プラットフォームで選ぶ。
 */
export const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * Read every pathspec as a plain name.
 *
 * `--` ends option parsing; it does not turn off **pathspec magic**. A filename
 * is not a pathspec — `a[bc].ts` is a glob — so scoping a review to that one
 * file also pulls in `ab.ts` and `ac.ts`, and a leading `:` opens the magic
 * syntax outright. Every command that takes a user-supplied path pins this.
 *
 * 日本語
 * すべての pathspec を通常の名前として読む。
 *
 * `--` が終わらせるのはオプションの解析であり、**pathspec マジック**（特殊構文）は無効に
 * ならない。ファイル名は pathspec ではない — `a[bc].ts` は glob である — ので、レビュー対象を
 * そのファイル 1 つに絞っても `ab.ts` と `ac.ts` まで含まれてしまい、先頭の `:` はマジック構文
 * そのものを開始する。ユーザー指定のパスを受け取るすべてのコマンドがこれを固定する。
 */
export const LITERAL_PATHSPECS = '--literal-pathspecs';
