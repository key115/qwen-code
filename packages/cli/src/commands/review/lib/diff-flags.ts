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
// /review で差分を取得する際に必ず使うフラグをここで管理する。
// レビュー全体で使う差分の取得経路は fetch-pr（PR のマージベースから head まで）と capture-local（作業ツリー）の二つ。
// 後段は同じパーサーで、片方でしか解析できない差分があると plan-diff が少ないチャンク数を返すだけで対象の取りこぼしが見えない。
// 両者が同じ設定を使えるよう、一覧を一か所に置く。

// 【補足】このファイルの役割: git diff を実行する際に付ける固定オプション（-c 設定と CLI フラグ）、
// 空の側を表す NULL_DEVICE、pathspec をリテラル扱いにする LITERAL_PATHSPECS を定義する。
// 利用側: lib/local-diff.ts（作業ツリーの差分取得）、fetch-pr.ts、lib/platform/aone.ts、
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
 */
// コマンドラインオプションで代用できない設定を上書きする。
// diff.suppressBlankEmpty が有効だと文脈の空行は空白1文字でなく長さゼロの行として出力される。
// 新しい側の行番号を数えるパーサーは、どちらを受け取るか把握する必要がある。
// core.quotePath=false は、非ASCIIバイトを含むパスをC言語風に引用する Git の既定動作を無効にする。
// parseDiff は引用を解除するので、チャンク計画と包含判定はどちらの表記でも正しいパスを返す。
// 取得側で表記を一つに定めれば、生の差分を読む側や、既存の読み手と同様に引用なしを想定する新たな読み手が、非ASCIIファイル名のあるリポジトリだけで誤動作するのを防げる。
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
  // 上記フラグで固定できないハンクの形もそろえる。
  // blob・モード・属性が同一でも diff.algorithm と diff.indentHeuristic でハンクの境界は変わるので、Git の既定値に固定して別のチェックアウトでも同じ表示にする。
  // ファイル別の判定が証明するのは内容であり、設定を一つずつ記録する方式ではない。
  // 内容はモードとオブジェクトID、および表示の有無を決める属性（binary、-diff、text、ドライバーの binary）で識別する。
  // 内容を隠し得る設定は下記の --no-ext-diff、--no-textconv、--ignore-submodules=none で固定する。
  // ハンク間の文脈、順序ファイル、関数名の見出し、ドライバー固有のアルゴリズム、リネーム上限といった残りの設定は、同じ変更行のまとまり・順序・ラベルだけを変える。
  // 上限によりリネームが削除と追加に分かれると見える範囲は増え、changedPairs に従いベースのない追加側へ判定を移さない。
  // 表示の形式は証明の対象外なので記録しない。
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
 */
// 解析するすべての差分でユーザー設定に優先させるフラグ。
// color.diff=always が付けるANSIエスケープだけでも diff --git 行がすべて認識不能になり、計画のチャンクがゼロになって対象を読めなくなる。
// diff.external と textconv フィルターは unified diff 以外を出力し得る。
// diff.mnemonicPrefix は stripPrefix が認識する a/ と b/ を i/ と w/ に変更する。
// diff.context はハンクの文脈行数を変え、diff.renames=false は移動を削除と追加に分ける。
// サブディレクトリで diff.relative が有効ならパスからリポジトリの接頭部分が消える。
// diff.ignoreSubmodules=all は変更された gitlink 自体を隠し、diff.submodule=log はその節全体を説明文に置き換える。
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
 */
// 差分の空の側を表すために Git が受け付ける名前。
// git diff --no-index でこの名前とファイルを比較すると、追跡していないファイルをインデックスに書かずに新規ファイルとして表示できる。
// diff-no-index.c の get_mode() は二通りの表記を通常の stat と区別して扱うが、ネイティブ Windows で特別扱いされるのは nul だけなので、動作環境に応じて選ぶ。
export const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

/**
 * Read every pathspec as a plain name.
 *
 * `--` ends option parsing; it does not turn off **pathspec magic**. A filename
 * is not a pathspec — `a[bc].ts` is a glob — so scoping a review to that one
 * file also pulls in `ab.ts` and `ac.ts`, and a leading `:` opens the magic
 * syntax outright. Every command that takes a user-supplied path pins this.
 */
// すべての pathspec を通常のファイル名として読む。
// -- が終了させるのはオプションの解析で、pathspec の特殊構文は引き続き解釈される。
// 例えば a[bc].ts をそのまま渡すと glob として ab.ts と ac.ts もレビュー対象に入り、先頭のコロンは特殊構文を直接開始する。
// ユーザー指定パスを扱うすべてのコマンドでこの扱いを固定する。
export const LITERAL_PATHSPECS = '--literal-pathspecs';
