/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import MarkdownIt from 'markdown-it';

import { indentColumns, stripSeverityPrefix } from './inline-counts.js';

// The attribution footer every posted review carries, stated once.
//
// `compose-review` composes it into the verdict body and `submit` strips
// forged copies before appending the real one to each inline comment — two
// producers by construction, plus the regex that must match both. They used
// to be side-by-side template literals with nothing asserting they stayed in
// step: a wording edit to one leaves the strip regex unable to match the
// composed footer (duplicates posted) or the summary carrying one version
// while the comments carry another — the exact attribution skew the startup
// version stamp exists to eliminate. Same shape as `inline-counts.ts`, which
// this directory already shares between the same two commands.
//
// 日本語
// 投稿されるすべてのレビューに付く帰属表示（attribution）のフッター。定義はここ 1 か所。
//
// compose-review はこれを判定本文（verdict body）に組み込み、submit は各行内コメントに本物を付ける前に偽造されたコピーを取り除く。
// 構造上 2 つの生成元があり、さらに両方に一致しなければならない正規表現がある。以前はそれらが並んだテンプレートリテラルで、
// 同期を保つことを確かめるものが何もなかった: 一方の文言を編集すると、除去の正規表現が組み立てたフッターに一致しなくなる（重複投稿）か、
// 要約とコメントで異なる版のフッターが付く。起動時のバージョンスタンプがなくすために存在する、帰属表示のずれそのものである。
// 同じ 2 つのコマンド間で既に共有している inline-counts.ts と同じ形である。
//
// 【補足】このファイルの役割: GitHub に投稿するレビュー本文・行内コメントのフッター（`_— <model> via Qwen Code /review (vX)_`）と
// 不可視マーカー（`<!-- qwen-review ... -->`）の生成・判定・除去。呼び出し元は compose-review.ts（本文の組み立て）、
// submit.ts（行内コメントの投稿）、presubmit.ts / pr-context.ts（過去投稿の認識）など。
// レビュー対象のコードや LLM が書いた本文は信頼できない入力なので、偽造フッター/マーカーを「GitHub が実際に表示する形」で
// 判定・除去すること（HTML コメント、文字参照、コードスパン、コードフェンス、引用ブロックの考慮）と、
// 正規表現の指数的バックトラック（ReDoS）を起こさないことが、このファイルの設計上の中心課題になっている。

/** The attribution marker the strip regex anchors on. （除去の正規表現が手がかりにする帰属表示のマーカー文字列。） */
export const FOOTER_MARKER = 'via Qwen Code /review';

/**
 * The invisible marker every attribution-OFF inline comment carries instead
 * of the footer. Renders as nothing on GitHub; it is the one signal that
 * survives the prefix strip and the footer removal, so `presubmit` can still
 * recognize earlier posts for dedup and `pr-context` can still promote an
 * unresolved Critical to the re-check section. The marker carries the
 * severity because the visible prefix that carried it is stripped in this
 * mode. Deliberately not added when attribution is on: the footer and the
 * visible prefix already identify and classify those posts.
 *
 * 日本語
 * 帰属表示を OFF にした行内コメントがフッターの代わりに持つ不可視のマーカー。GitHub では何も表示されない。
 * 接頭辞の除去とフッターの削除を生き延びる唯一の目印なので、presubmit は重複排除のために以前の投稿を認識でき、
 * pr-context は未解決の Critical を再確認の節に昇格できる。このモードでは重大度を運んでいた可視の接頭辞が除かれるので、
 * マーカーが重大度を運ぶ。帰属表示が ON のときは意図的に付けない: フッターと可視の接頭辞が既にそれらの投稿を識別・分類している。
 */
export const COMMENT_MARKER = '<!-- qwen-review -->';

/** The marker with the finding's severity — the shape `submit` posts. （finding の重大度付きのマーカー。submit が投稿する形。） */
export function commentMarker(severity: 'critical' | 'suggestion'): string {
  return `<!-- qwen-review ${severity} -->`;
}

/** The trailing shape `submit` posts on attribution-off comments. （submit が帰属表示 OFF のコメントの末尾に付ける形。） */
const POSTED_MARKER_RE = /<!-- qwen-review (?:critical|suggestion) -->$/;

/**
 * The canonical attribution footer as it trails a one-line note — the
 * exact tail `normalizeInlineComments` appends, not "any italic line":
 * `_— <model> via Qwen Code /review (vX)_`. A permissive `_—[^\n]*_`
 * read a comment whose own second paragraph is italic prose as a ruling
 * note (#9940 review, round 31 reverse audit).
 *
 * 日本語
 * 1 行の注記の後ろに付く正規のフッター。normalizeInlineComments が付ける末尾そのもの（`_— <model> via Qwen Code /review (vX)_`）であり、
 * 「任意の斜体の行」ではない。緩い `_—[^\n]*_` は、2 段落目が斜体の文章であるコメントを判定の注記と読んでしまった
 * （#9940 のレビュー、ラウンド 31 の逆監査）。
 */
const CANONICAL_FOOTER_TAIL =
  '\\r?\\n[ \\t\\r\\n]*_— (?:(?! via Qwen Code /review)[^\\r\\n\\u2028\\u2029])* via Qwen Code /review(?: \\(v[A-Za-z0-9._+-]{0,200}…?\\)?)?_';

/**
 * The trailing marker the thread lifecycle's `R<id> fixed by <what>` reply
 * carries — a NOTE the review bot posts inside a thread, not a finding.
 * Machine-recognisable so the autofix census can skip it (a round that
 * rules findings fixed and approves must not select the PR for a round
 * with nothing to address), and deliberately NOT the posted comment-marker
 * shape: `carriesCommentMarker` stays false on it, so presubmit reads no
 * carried id off the ruling (#9940 review, round 28).
 *
 * 日本語
 * スレッドのライフサイクルにおける `R<id> fixed by <what>` という返信が末尾に持つマーカー。レビュー bot がスレッド内に投稿する「注記」であり、
 * 指摘ではない。autofix の集計がそれを飛ばせるよう機械的に認識でき（指摘を修正済みと判定して承認したラウンドが、対応すべきものがないラウンドに
 * PR を選んではならない）、意図的に投稿用のコメントマーカーとは別の形にしている: carriesCommentMarker はこれに対して false のままなので、
 * presubmit は判定の注記から ID を読み取らない（#9940 のレビュー、ラウンド 28）。
 */
export const FIXED_RULING_MARKER = '<!-- qwen-review-fixed-ruling -->';

/**
 * The ruling note's posted SHAPE, anchored over the WHOLE body: the one
 * `submit` assembles as `${fixedRulingLine(id, by)} ${FIXED_RULING_MARKER}`
 * (the by-less `R<id> fixed` form included), plus the attribution footer
 * `normalizeInlineComments` appends under attribution on and nothing
 * else.
 *
 * Readers must match THIS, never the marker as a substring: the marker
 * string is public, a review of the file that defines it quotes it
 * verbatim, and a substring test demoted such a Critical out of the
 * blocker re-check (#9940 review, round 30). The autofix census applies
 * the same anchored shape from its own workflow-level env.
 *
 * Every whitespace class here is spelled out for the same reason the `by`
 * class is: `\s` is NOT the same set in the two engines — Oniguruma's
 * matches U+0085 and JS's does not, JS's matches U+FEFF and Oniguruma's
 * does not — and a note the census reads as a note while this side reads
 * it as a finding is dropped from the census with the finding inside it
 * (#9940 review, round 31 reverse audit).
 *
 * The `by` clause is spelled as an explicit not-a-line-break class rather
 * than `.`: jq's `[^\n]` admits `\r`, U+2028 and U+2029 while JS's `.`
 * does not, and the census must not DROP a comment this side counts — the
 * two dialects agree only when both name the same line breaks (#9940
 * review, round 31 reverse audit). On THIS side that class is a NO-OP —
 * without `s`, JS's `.` is already exactly it — so nothing here reddens
 * if it is loosened; what it buys is a spelling the census can copy, and
 * the cross-dialect cell over `RULING_CORPUS` is what holds the copy
 * honest. The footer tail names the same set for the same reason, and
 * THERE it is not a no-op: `[^\n]` inside a character class admits all
 * three, and a "footer" carrying a live finding after a `\r` read as a
 * note in both engines.
 *
 * The two whitespace runs after the marker must not OVERLAP. Spelled
 * `[ \t]*(?:tail)?[ \t\r\n]*$`, a run of spaces has no unique split and
 * the match is quadratic: the census dialect ABORTS (`retry-limit-in-match`)
 * and the scan step, running under `set -e`, fails whole. The trailing run
 * therefore starts at a line break (#9940 review, round 31 reverse audit).
 *
 * Anchored over the WHOLE body, not one line. `^` alone is only worth
 * anything while the severity marker leads the body: under
 * `review.attribution: false` the post strips it, and a Critical whose
 * claim line opens by quoting a ruling then matched and demoted itself.
 * Anchoring that LINE at both ends closed the opening quotation but not a
 * comment that quotes the whole note and then states its own finding
 * underneath — the natural way to say "this was ruled fixed last round
 * and is not" — which the census dropped wholesale, the live Critical
 * with it. A real note is the note and, under attribution on, its footer;
 * anything carrying further prose fails closed toward COUNTING (#9940
 * review, round 31).
 *
 * 日本語
 * 判定の注記が投稿される「形」。本文「全体」に対して固定（アンカー）する: submit が `${fixedRulingLine(id, by)} ${FIXED_RULING_MARKER}` として
 * 組み立てるもの（by のない `R<id> fixed` 形を含む）に、帰属表示 ON のときに normalizeInlineComments が付けるフッターが加わり、それ以外は何もない。
 *
 * 読み手はマーカーを部分文字列として照合してはならず、必ずこの形で照合する: マーカー文字列は公開されており、それを定義するファイルのレビューは
 * それを逐語で引用する。部分文字列の判定は、そのような Critical をブロッカーの再確認から格下げしてしまった（#9940 のレビュー、ラウンド 30）。
 * autofix の集計も、ワークフロー側の環境変数から同じ固定形を適用する。
 *
 * ここでの空白の文字クラスはすべて、by のクラスと同じ理由で明示的に書き出している: `\s` は 2 つのエンジンで同じ集合ではない
 * （Oniguruma のものは U+0085 に一致し JS のものは一致しない。JS のものは U+FEFF に一致し Oniguruma のものは一致しない）。
 * 集計側が注記と読み、こちら側が指摘と読む注記は、中の指摘ごと集計から落ちてしまう（#9940 のレビュー、ラウンド 31 の逆監査）。
 *
 * by の節は `.` ではなく明示的な「改行以外」のクラスで書く: jq の `[^\n]` は `\r`、U+2028、U+2029 を許すが JS の `.` は許さない。
 * 集計はこちらが数えるコメントを「落として」はならず、2 つの方言が一致するのは両者が同じ改行を名指しする場合だけである（同上）。
 * こちら側ではそのクラスは何もしない（`s` フラグなしの JS の `.` はまさにそれ）ので、緩めても何も赤くならない。得られるのは集計側が
 * コピーできる綴りであり、RULING_CORPUS に対する方言横断のテストがそのコピーの正しさを保つ。フッター末尾も同じ理由で同じ集合を
 * 名指しし、そちらでは何もしないわけではない: 文字クラス内の `[^\n]` は 3 つすべてを許し、`\r` の後に有効な指摘を持つ「フッター」が
 * 両エンジンで注記と読まれていた。
 *
 * マーカーの後の 2 つの空白の並びは重なってはならない。`[ \t]*(?:tail)?[ \t\r\n]*$` と書くと、空白の並びに一意な分割がなく照合は 2 乗の
 * 計算量になる: 集計側の方言は中断し（retry-limit-in-match）、`set -e` で動く走査ステップ全体が失敗する。そのため末尾の並びは改行から始める
 * （同上）。
 *
 * 1 行ではなく本文「全体」に固定する。`^` だけが意味を持つのは重大度マーカーが本文の先頭にある間だけである: `review.attribution: false` の下では
 * 投稿時にそれが除かれ、判定を引用して始まる主張行を持つ Critical が一致して自分を格下げしていた。その「行」を両端で固定すると先頭の引用は
 * 塞げたが、注記全体を引用してからその下に自分の指摘を書くコメント（「前のラウンドで修正済みと判定されたが直っていない」と言う自然な書き方）は
 * 塞げず、集計はそれを丸ごと落とし、有効な Critical も一緒に落ちた。本物の注記は、注記そのものと（帰属表示 ON なら）そのフッターだけである。
 * それ以上の文章を含むものは「数える」側に倒れる（#9940 のレビュー、ラウンド 31）。
 *
 * 【補足】ここでの「集計（census）」は GitHub Actions のワークフロー側で jq（Oniguruma 正規表現）を使って同じ判定を行う処理を指す。
 * JS と jq で同じ意味になるよう、正規表現を両方言で互換な書き方に限定している。
 */
export const FIXED_RULING_SHAPE_RE = new RegExp(
  `^R\\d+-\\d+ fixed(?: by [^\\r\\n\\u2028\\u2029]*?)? ${FIXED_RULING_MARKER}[ \\t]*(?:${CANONICAL_FOOTER_TAIL}[ \\t]*)?(?:[\\r\\n][ \\t\\r\\n]*)?$`,
);

/** Whether the body ends with the posted marker shape. （本文が投稿用マーカーの形で終わっているか。） */
export function carriesCommentMarker(body: string): boolean {
  return POSTED_MARKER_RE.test(body.trimEnd());
}

/**
 * The severity a posted marker carries — read ONLY from the trailing shape
 * `submit` appends. An unanchored read returns a marker quoted or planted
 * mid-body (the string is public; a code sample in the reviewed diff can
 * contain it), which would let the plant choose the severity the classifier
 * sees.
 *
 * 日本語
 * 投稿されたマーカーが運ぶ重大度。submit が付ける末尾の形から「だけ」読む。固定しない読み取りは、本文の途中に引用・仕込まれたマーカー
 * （文字列は公開されており、レビュー対象の差分のコード例に含まれ得る）を返してしまい、仕込んだ側が分類器の見る重大度を選べることになる。
 */
export function commentMarkerSeverity(
  body: string,
): 'critical' | 'suggestion' | null {
  const m = /<!-- qwen-review (critical|suggestion) -->$/.exec(body.trimEnd());
  return m === null ? null : (m[1] as 'critical' | 'suggestion');
}

/**
 * Whether the invisible marker `submit` appends to an attribution-off post
 * would land INSIDE a code fence (or an HTML block) still open at the
 * body's end — rendered as visible code instead of nothing, with the
 * claim vanished into the fence's info string when the delimiter carries
 * one. The attribution-off prefix strip can move a fence delimiter to
 * line-leading position, creating the exposure on a draft whose delimiter
 * sat mid-line, so the check runs on the POST-strip shape, mirroring the
 * fence refusal `ingestEntryList` applies to the body lists.
 *
 * 日本語
 * 帰属表示 OFF の投稿に submit が付ける不可視マーカーが、本文末尾でまだ開いているコードフェンス（または HTML ブロック）の「中」に入ってしまうか。
 * そうなると何も表示されない代わりに可視のコードとして表示され、区切りが情報文字列（info string）を持つ場合は主張がそこに消える。
 * 帰属表示 OFF の接頭辞除去はフェンスの区切りを行頭に移すことがあり、区切りが行の途中にあった下書きでこの問題を生むので、
 * 確認は除去「後」の形で行う。ingestEntryList が本文の一覧に適用するフェンスの拒否と対になる。
 */
export function swallowsAppendedMarker(body: string): boolean {
  const lines = scanLines(`${body}\n\n${COMMENT_MARKER}`);
  const last = lines[lines.length - 1];
  return last !== undefined && (last.kind === 'fence' || last.kind === 'html');
}

/**
 * Bare marker LINES removed from a body — used by `submit` before appending
 * the canonical marker, so a marker quoted from the reviewed code (or
 * planted to be mistaken for one) cannot survive next to the real one.
 * Fence- and indentation-aware like `stripForgedFooterLines`. The blockquote
 * allowance runs to any depth: a marker renders as nothing quoted at level
 * two exactly as at level one, and a surviving quoted marker beside the
 * canonical one is the plant this strip exists to remove.
 *
 * 日本語
 * 本文から単独のマーカー「行」を取り除く。submit が正規のマーカーを付ける前に使い、レビュー対象のコードから引用された（または本物と
 * 誤認させるために仕込まれた）マーカーが本物の横に残らないようにする。stripForgedFooterLines と同様にフェンスとインデントを考慮する。
 * 引用ブロックはどの深さでも許す: マーカーは 2 段目の引用でも 1 段目と同じく何も表示されず、正規のマーカーの横に残った引用マーカーこそ、
 * この除去が取り除くための仕込みである。
 */
export function stripCommentMarkerLines(body: string): string {
  if (!body.includes('<!-- qwen-review')) return body;
  return mapLinesAware(body, (line) =>
    /^[ \t]{0,3}(?:>[ \t]*)*<!-- qwen-review (?:critical|suggestion)? -->[ \t]*\r?$/.test(
      line,
    )
      ? null
      : line,
  );
}

/**
 * A footer SPAN removed wherever it sits in a (single-line) string — the
 * sanitation for ledger titles, where a forged footer ending the first line
 * of a multi-line entry would otherwise survive the whole-line strips.
 * The version content admits only the shape `footerVersion` validates, and
 * its closing paren is optional — together they cover the looping-model
 * truncation (most mid-character cuts land inside the version parens — the
 * footer's final characters) without letting a cut inside the parens
 * swallow the prose after the span. The trailing `…` is likewise optional:
 * `reviewFooter` caps an interpolation past MODEL_ID_MAX_CHARS at the cap
 * plus that ellipsis, so the canonical capped footer must strip like any
 * forged one.
 *
 * Two branches, tried in order: a span CLOSED by its `_` lets the middle
 * run past an earlier marker phrase, so a doubled-marker span strips whole
 * (the whole-line twin's semantics); the unclosed fallback stops at the
 * first marker, so a truncated span mid-prose cannot swallow the prose
 * after it. In both, the middle cannot cross another span's `_— ` opener.
 *
 * 日本語
 * （1 行の）文字列のどこにあってもフッターの「スパン」を取り除く。台帳（ledger）のタイトルの浄化用で、複数行の項目の 1 行目の末尾にある
 * 偽造フッターは、行全体の除去では残ってしまう。バージョン部分は footerVersion が検証する形だけを許し、閉じ括弧は省略可能:
 * この 2 つで、ループするモデルによる切り詰め（文字の途中での切断の多くはバージョンの括弧内、つまりフッターの最後の数文字に落ちる）を扱いつつ、
 * 括弧内での切断がスパンの後の文章を飲み込むのを防ぐ。末尾の `…` も同様に省略可能: reviewFooter は MODEL_ID_MAX_CHARS を超える埋め込み値を
 * 上限 + 省略記号に切り詰めるので、正規の切り詰め済みフッターも偽造されたものと同様に除去されなければならない。
 *
 * 2 つの分岐を順に試す: `_` で「閉じた」スパンは中央部が前のマーカー句を越えて伸びられるので、マーカーが二重のスパンも丸ごと除去される
 * （行全体の除去と同じ意味論）。閉じていない場合の代替は最初のマーカーで止まるので、文章の途中で切り詰められたスパンがその後の文章を
 * 飲み込むことはない。どちらでも、中央部は別のスパンの開始 `_— ` を越えられない。
 */
const FOOTER_SPAN_RE =
  /_— (?:(?:(?!_— )[^\n]){0,400}? via Qwen Code \/review(?: \(v[A-Za-z0-9._+-]{0,200}…?\)?)?_|(?:(?! via Qwen Code \/review)[^\n]){0,400}? via Qwen Code \/review(?: \(v[A-Za-z0-9._+-]{0,200}…?\)?)?_?)[ \t]*/g;

/**
 * The named HTML5 entities decoding to characters the footer's literal
 * anchors carry — `/` of `/review` first among them. Numeric references
 * need no table; these are the named spellings for the same job.
 *
 * 日本語
 * フッターの固定部分が含む文字にデコードされる、HTML5 の名前付き文字参照（その筆頭は `/review` の `/`）。数値文字参照には表は要らず、
 * これらは同じ目的のための名前付きの綴りである。
 */
const NAMED_ENTITY_DECODES: ReadonlyMap<string, string> = new Map([
  ['sol', '/'],
  ['num', '#'],
  ['lpar', '('],
  ['rpar', ')'],
  ['period', '.'],
  ['comma', ','],
  ['lowbar', '_'],
  ['excl', '!'],
  ['mdash', '\u2014'],
  ['ndash', '\u2013'],
]);

/** The displayed projection of a string, with an index map back to it. （文字列の「表示上の射影（projection）」と、元の文字列への位置の対応表。） */
interface Projection {
  /** The string the strips match on. （除去処理が照合に使う文字列。） */
  text: string;
  /** For each projection char, the original index it starts at. （射影の各文字について、それが始まる元の位置。） */
  starts: number[];
  /** For each projection char, the exclusive original index after it. （射影の各文字について、その直後の元の位置（排他的）。） */
  ends: number[];
}

/**
 * The projection every footer/marker strip matches on: what GitHub DISPLAYS
 * once the invisible inline constructs are resolved. HTML comments are
 * removed and entity references decoded (they never render), so a forged
 * footer hiding either inside the marker phrase is matched through; code
 * spans are masked in place — inline code renders VISIBLY, never as
 * attribution, so a footer quoted inside one must stay, while a forged
 * footer merely WRAPPING one is matched around the mask. A lone backtick is
 * no code span in CommonMark and stays literal. The strips used to match
 * the raw bytes and disagreed with their own `rendersAsNothing` gate, which
 * projects first — one projection for all of them ends the disagreement.
 *
 * An UNCLOSED comment opener has two readings, and the caller picks. In a
 * multi-line body it runs to the end of the input (`'swallow'`): a
 * line-leading opener opens a comment block GitHub renders as nothing to
 * the end, and the attribution-off line strips rely on that reading to
 * remove a forged footer trailed by junk. On a folded SINGLE line
 * (`'literal'`) there is no later line for a closer to sit on, so
 * CommonMark's inline HTML rule never fires: GitHub escapes the opener to
 * literal text and everything after it renders as prose — swallowing there
 * hid a forged footer the render shows, on the one-line channels whose fold
 * puts a witness block's quoted `<!--` on the footer's own line.
 *
 * 日本語
 * すべてのフッター/マーカー除去が照合に使う射影: 不可視のインライン構造を解決した後に GitHub が「表示する」もの。HTML コメントは取り除き、
 * 文字参照はデコードする（どちらも表示されない）ので、マーカー句の中にどちらかを隠した偽造フッターも照合で捕まえられる。コードスパンは
 * その場でマスクする: インラインコードは帰属表示としてではなく「可視」に表示されるので、その中に引用されたフッターは残さなければならず、
 * 一方でコードスパンを「包む」だけの偽造フッターはマスクの周りで照合される。単独のバッククォートは CommonMark ではコードスパンではなく
 * 文字のまま残る。以前は除去が生のバイト列に対して照合し、先に射影する自分自身の rendersAsNothing のゲートと食い違っていた。
 * すべてで 1 つの射影を使うことで食い違いをなくす。
 *
 * 閉じていないコメントの開始には 2 つの読み方があり、呼び出し側が選ぶ。複数行の本文では入力の最後まで続く（'swallow'）: 行頭の開始は、
 * GitHub が最後まで何も表示しないコメントブロックを開き、帰属表示 OFF の行除去は、後ろにゴミが続く偽造フッターを取り除くのにこの読み方に頼る。
 * 1 行に畳んだ場合（'literal'）は閉じを置く後続の行がないので、CommonMark のインライン HTML 規則は発火しない: GitHub は開始を文字として
 * エスケープし、その後はすべて文章として表示される。そこで飲み込むと、表示に現れる偽造フッターを隠してしまった。証人ブロックの引用された `<!--`
 * がフッター自身の行に畳まれる、1 行チャネルでのことである。
 *
 * 【補足】処理の概要: 入力を 1 文字ずつ走査し、(a) バッククォートの並び → 対応する閉じがあればコードスパン全体を \u0000 でマスク、
 * (b) `<!--` → `-->` まで削除（閉じがなければ unclosedOpener に従う）、(c) `&...;` → 数値/名前付き文字参照をデコード、
 * (d) それ以外 → そのまま、として text を作る。starts/ends は射影の各文字が元の文字列のどこに当たるかを記録し、
 * 射影上で見つけた一致を元の文字列の範囲に戻すのに使う（stripByProjection）。
 */
function projectInvisibles(
  input: string,
  unclosedOpener: 'swallow' | 'literal' = 'swallow',
): Projection {
  let text = '';
  const starts: number[] = [];
  const ends: number[] = [];
  const push = (chars: string, start: number, end: number): void => {
    for (let k = 0; k < chars.length; k++) {
      starts.push(start);
      ends.push(end);
    }
    text += chars;
  };
  const n = input.length;
  let i = 0;
  while (i < n) {
    const ch = input[i]!;
    if (ch === '`') {
      let runEnd = i;
      while (runEnd < n && input[runEnd] === '`') runEnd++;
      const runLen = runEnd - i;
      // A span closes on the next run of EXACTLY the same length on this
      // line; runs of other lengths inside are its content.
      // 日本語
      // スパンは、この行内で「ちょうど同じ長さ」の次のバッククォートの並びで閉じる。途中の別の長さの並びは内容である。
      let closeEnd = -1;
      let j = runEnd;
      while (j < n && input[j] !== '\n') {
        if (input[j] === '`') {
          let k = j;
          while (k < n && input[k] === '`') k++;
          if (k - j === runLen) {
            closeEnd = k;
            break;
          }
          j = k;
        } else {
          j++;
        }
      }
      if (closeEnd === -1) {
        push(input.slice(i, runEnd), i, runEnd);
        i = runEnd;
      } else {
        push('\u0000'.repeat(closeEnd - i), i, closeEnd);
        i = closeEnd;
      }
      continue;
    }
    if (ch === '<' && input.startsWith('<!--', i)) {
      const close = input.indexOf('-->', i + 4);
      if (close === -1 && unclosedOpener === 'literal') {
        push('<!--', i, i + 4);
        i += 4;
        continue;
      }
      i = close === -1 ? n : close + 3;
      continue;
    }
    if (ch === '&') {
      const rest = input.slice(i, i + 40);
      let m = /^&#0*(\d+);/.exec(rest);
      let decoded: string | undefined;
      let len = 0;
      if (m !== null) {
        const cp = Number(m[1]);
        if (cp > 0 && cp <= 0x10ffff) {
          decoded = String.fromCodePoint(cp);
          len = m[0].length;
        }
      } else if ((m = /^&#[xX]0*([0-9a-fA-F]+);/.exec(rest)) !== null) {
        const cp = Number.parseInt(m[1]!, 16);
        if (cp > 0 && cp <= 0x10ffff) {
          decoded = String.fromCodePoint(cp);
          len = m[0].length;
        }
      } else if ((m = /^&([a-z]+);/.exec(rest)) !== null) {
        decoded = NAMED_ENTITY_DECODES.get(m[1]!);
        len = m[0].length;
      }
      if (decoded !== undefined) {
        push(decoded, i, i + len);
        i += len;
        continue;
      }
    }
    push(ch, i, i + 1);
    i++;
  }
  return { text, starts, ends };
}

/**
 * Remove every match `re` finds on the line's displayed projection, cutting
 * the corresponding original spans. `re` must be global and match at least
 * one character.
 *
 * 日本語
 * 行の表示上の射影で re が見つけたすべての一致を取り除き、対応する元のスパンを切り取る。re はグローバルで、少なくとも 1 文字に一致しなければならない。
 */
function stripByProjection(line: string, re: RegExp): string {
  const proj = projectInvisibles(line);
  re.lastIndex = 0;
  const first = re.exec(proj.text);
  if (first === null) return line;
  let out = line.slice(0, proj.starts[first.index]);
  let prev = proj.ends[first.index + first[0].length - 1]!;
  for (;;) {
    const m = re.exec(proj.text);
    if (m === null) break;
    out += line.slice(prev, proj.starts[m.index]);
    prev = proj.ends[m.index + m[0].length - 1]!;
  }
  return out + line.slice(prev);
}

// 【補足】1 行から偽造フッターのスパンを除去する。'/review' も '&' も含まなければ射影を作らずにそのまま返す（高速化）。
function stripFooterSpanInLine(line: string): string {
  // The projection can only forge the marker phrase out of a literal
  // `/review` or an entity reference — anything else cannot match.
  // 日本語
  // 射影がマーカー句を作り出せるのは、文字どおりの `/review` か文字参照からだけである。それ以外は一致し得ない。
  if (!line.includes('/review') && !line.includes('&')) return line;
  return stripByProjection(line, FOOTER_SPAN_RE);
}

// 【補足】テキスト中のフッタースパンを除去する公開関数。1 行ならインデント（コードブロック）を考慮して直接、
// 複数行なら段落の折り返しをまたぐスパンを処理してから行ごとに除去する。
export function stripFooterSpans(text: string): string {
  // `/review`, not FOOTER_MARKER: re-wrapping can split the marker phrase
  // across a soft break, and only `/review` survives every split point
  // short of the word itself — and an entity reference can stand in for
  // any character of it, so an `&` must open the gate too.
  // 日本語
  // FOOTER_MARKER ではなく `/review` で判定する: 折り返しはソフト改行でマーカー句を分割し得て、語そのものの内部以外のどの分割点でも
  // 残るのは `/review` だけである。さらに文字参照がそのどの文字の代わりにもなり得るので、`&` もゲートを開けなければならない。
  if (!text.includes('/review') && !text.includes('&')) return text;
  // One line by the file's own line-ending model (`LINE_ENDING_RE`): a
  // bare-CR body is multi-line here as everywhere else, or its first
  // line's indentation judged every line (#9940 review, round 28).
  // 日本語
  // このファイル自身の改行モデル（LINE_ENDING_RE）での 1 行: CR だけの本文も、他の場所と同じくここでも複数行である。
  // さもないと 1 行目のインデントですべての行を判定してしまう（#9940 のレビュー、ラウンド 28）。
  if (!/[\r\n]/.test(text)) {
    // A single line indented four columns is an indented code block — the
    // span in it is quotation, as the multi-line path's line map already
    // treats it (a marker-stripped body whose kept code block is one line
    // arrives here) (#9940 review, audit 5).
    // 日本語
    // 4 カラムインデントした 1 行はインデントされたコードブロックであり、その中のスパンは引用である。複数行の経路の行マップも既にそう扱う
    // （コードブロックを残したままマーカーを除いた本文で、そのブロックが 1 行のものがここに来る）（#9940 のレビュー、監査 5）。
    if (indentColumns(text) >= 4) return text;
    const stripped = stripFooterSpanInLine(text);
    if (stripped === text) return text;
    // The line's own indentation stays (four columns is a code block, and
    // the span inside it was quotation); only the space a removed span
    // left behind goes (#9940 review, audit 5).
    // 日本語
    // 行自身のインデントは残す（4 カラムはコードブロックで、その中のスパンは引用だった）。取り除くのは、除去したスパンが残した空白だけ（同上）。
    const indent = /^[ \t]*/.exec(text)?.[0] ?? '';
    return indent + stripped.slice(indent.length).trim();
  }
  const rejoined = stripSplitFooterSpans(text);
  return mapLinesAware(rejoined, (line) => stripFooterSpanInLine(line));
}

/** Lines GitHub renders as their own blocks — a paragraph run ends at them. （GitHub が独立したブロックとして表示する行。段落の並びはそこで終わる。） */
const RUN_BREAK_RE =
  /^(?:#{1,6}(?:[ \t]|$)|[-*+][ \t]|\d{1,9}[.)][ \t]|(?:\*[ \t]*){3,}$|(?:-[ \t]*){3,}$|(?:_[ \t]*){3,}$)/;

/**
 * A forged footer re-wrapped onto the next line survives the per-line
 * strips — neither half contains the marker — but GitHub renders a soft
 * break inside a paragraph as a space, so the two halves DISPLAY rejoined.
 * Where joining a paragraph's lines reveals a footer span the per-line
 * strip misses, the paragraph goes out on its joined, stripped form:
 * exactly what GitHub would have rendered. Paragraphs are runs of ordinary
 * text lines at ONE blockquote depth; fenced/indented code and HTML blocks
 * keep their literal breaks, a hard break (two trailing spaces or a
 * backslash) ends the run — it renders a line break, not a space — and so
 * do the lines GitHub renders as separate blocks: list items, headings,
 * thematic breaks, and any quote-depth change.
 *
 * 日本語
 * 次の行に折り返された偽造フッターは行ごとの除去を生き延びる（どちらの半分もマーカーを含まない）。しかし GitHub は段落内のソフト改行を空白として
 * 表示するので、2 つの半分は「表示上は」つながる。段落の行をつなぐと行ごとの除去が見逃すフッタースパンが現れる場合、その段落はつないで除去した形で
 * 出力する: GitHub が表示したはずのものそのものである。段落は「1 つの」引用の深さにある通常のテキスト行の並びである。フェンス/インデントの
 * コードと HTML ブロックは文字どおりの改行を保ち、ハード改行（末尾の 2 つの空白かバックスラッシュ）は並びを終わらせる（空白ではなく改行として
 * 表示されるため）。GitHub が別のブロックとして表示する行（リスト項目、見出し、区切り線、引用の深さの変化）も同様である。
 */
function stripSplitFooterSpans(text: string): string {
  let changed = false;
  const out: string[] = [];
  let para: string[] = [];
  let paraDepth = 0;
  const flush = (): void => {
    if (para.length > 1) {
      const joinedStripped = stripFooterSpanInLine(
        para.map((l) => l.trimEnd()).join(' '),
      );
      // Whitespace-squashed comparison: a span one line already carries
      // strips per-line as well, and differs from the joined strip only in
      // spacing — no split span, no rewrite.
      // 日本語
      // 空白を詰めて比較する: 1 行が既に含んでいるスパンは行ごとの除去でも取り除かれ、つないだ除去とは空白だけが異なる。分割されたスパンがなければ書き換えない。
      const squashed = (s: string): string => s.replace(/\s+/g, ' ').trim();
      if (
        squashed(joinedStripped) !==
        squashed(para.map(stripFooterSpanInLine).join(' '))
      ) {
        out.push(joinedStripped);
        changed = true;
        para = [];
        return;
      }
    }
    out.push(...para);
    para = [];
  };
  for (const { line, kind, depth, content } of scanLines(text)) {
    if (
      kind === 'text' &&
      line.trim() !== '' &&
      !/(?:[ \t]{2,}|\\)\r?$/.test(line) &&
      !RUN_BREAK_RE.test(content.trimStart())
    ) {
      if (para.length > 0 && depth !== paraDepth) flush();
      para.push(line);
      paraDepth = depth;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();
  return changed ? out.join('\n') : text;
}

/**
 * The widest string either footer interpolation carries — the modelId and
 * the CLI version both. The footer rides the body's last-resort tail,
 * which the body budget can only hold as a BOUNDED contributor: an
 * unbounded interpolation emptied the rung-3 cut — and past the budget
 * composed a body GitHub rejects whole, blockers included. Real model
 * names and version stamps are a few dozen characters.
 *
 * 日本語
 * フッターのどちらの埋め込み値（モデル ID と CLI バージョン）でも許す最大の長さ。フッターは本文の最後の手段の末尾に乗り、本文の予算はそれを
 * 「上限のある」寄与としてしか保持できない: 上限のない埋め込みは段階 3 の切り詰めを空にし、予算を超えると GitHub がブロッカーごと丸ごと拒否する
 * 本文を組み立ててしまった。実際のモデル名とバージョンスタンプは数十文字である。
 */
export const MODEL_ID_MAX_CHARS = 200;

// 【補足】呼び出し例: reviewFooter('qwen3-max', '0.5.0') → `_— qwen3-max via Qwen Code /review (v0.5.0)_`。
// バージョンが FOOTER_VERSION_RE に合わなければ `(v…)` 部分を省く。長すぎる値は MODEL_ID_MAX_CHARS で `…` 付きに切り詰める。
/** The footer naming the reviewing model and the CLI version it ran under. （レビューしたモデルと、それが実行された CLI のバージョンを示すフッター。） */
export function reviewFooter(modelId: string, cliVersion: string): string {
  const name =
    modelId.length <= MODEL_ID_MAX_CHARS
      ? modelId
      : `${modelId.slice(0, MODEL_ID_MAX_CHARS - 1)}…`;
  // The version slot carries only the charset the readers accept. The
  // startup stamp goes through `footerVersion`, but the fallback
  // (`CLI_VERSION`, else the package version) reached this unchecked, and
  // a version like `0.1.0 (nightly)` built a CANONICAL note that neither
  // the ruling-shape matcher nor the census filter recognises — the
  // "ruling note re-posted forever" this module names (#9940 review, round
  // 31 reverse audit). Checked BEFORE the cap, whose ellipsis both readers
  // accept but the charset does not.
  // 日本語
  // バージョン欄には読み手が受け付ける文字集合だけを入れる。起動時のスタンプは footerVersion を通るが、代替値（CLI_VERSION、なければパッケージの
  // バージョン）は未検査のままここに来ていた。`0.1.0 (nightly)` のようなバージョンは、判定形の照合器も集計のフィルターも認識しない「正規の」注記を作り、
  // このモジュールが挙げる「判定の注記が永遠に再投稿される」問題になった（#9940 のレビュー、ラウンド 31 の逆監査）。上限での切り詰めより「前に」確認する。
  // 切り詰めの省略記号は両方の読み手が受け付けるが、文字集合は受け付けないからである。
  const version = FOOTER_VERSION_RE.test(cliVersion)
    ? cliVersion.length <= MODEL_ID_MAX_CHARS
      ? cliVersion
      : `${cliVersion.slice(0, MODEL_ID_MAX_CHARS - 1)}…`
    : undefined;
  return version === undefined
    ? `_— ${name} ${FOOTER_MARKER}_`
    : `_— ${name} ${FOOTER_MARKER} (v${version})_`;
}

/**
 * One or more trailing footers, with the whitespace around them.
 *
 * Two invariants keep the match from exploding on the model-authored bodies
 * this regex strips, both against the same failure shape — a forged-footer
 * run the trailing `$` cannot match (footers followed by ordinary text is
 * the natural output of a model looping on the same comment): the leading
 * `\s*` sits OUTSIDE the repeated group, so the whitespace between two
 * footers has exactly one owner instead of being splittable across
 * iterations, and the guarded `[^\n]` cannot consume past another footer's
 * start, so a run of footers joined on ONE line parses exactly one way
 * instead of the 2^(N-1) partitions the engine otherwise enumerates before
 * giving up.
 *
 * The closing `_` is optional because a looping model truncates the forged
 * footer it cuts off mid-character, and an unstripped unclosed copy would
 * post as a duplicate attribution line above the canonical one. The closing
 * paren of the version group is optional for the same reason: most
 * mid-character cuts land inside the parens — the footer's final ~10
 * characters.
 *
 * The version CONTENT is bounded to the shape `footerVersion` validates —
 * FOOTER_SPAN_RE's treatment. An unbounded run made the optional paren eat
 * authored prose after a cut opened inside the parens when the match
 * succeeded, and enumerate exponential whitespace partitions when it
 * failed: the version span both swallowed subsequent footers on a line and
 * split trailing whitespace with the `\s*` after it, so a refusing footer
 * run no longer parsed exactly one way. The capped trailing `…`
 * `reviewFooter` writes for an interpolation past MODEL_ID_MAX_CHARS is
 * admitted — the canonical capped footer must strip like any forged one.
 *
 * 日本語
 * 末尾の 1 つ以上のフッターと、その周りの空白。
 *
 * この正規表現が除去するモデル作成の本文で照合が爆発しないよう、2 つの不変条件を保つ。どちらも同じ失敗の形（末尾の `$` が一致できない
 * 偽造フッターの並び。フッターの後に普通の文章が続くのは、同じコメントでループするモデルの自然な出力である）に対するもの:
 * 先頭の `\s*` は繰り返しグループの「外」に置くので、2 つのフッターの間の空白の持ち主はちょうど 1 つになり、繰り返しをまたいで分割できない。
 * また、ガード付きの `[^\n]` は別のフッターの開始を越えて消費できないので、1 行につながったフッターの並びはちょうど 1 通りにしか解析されず、
 * エンジンが諦める前に列挙する 2^(N-1) 通りの分割にはならない。
 *
 * 閉じの `_` が省略可能なのは、ループするモデルが文字の途中で切った偽造フッターを切り詰めるためで、除去されない閉じていないコピーは正規のものの上に
 * 重複した帰属表示の行として投稿されてしまう。バージョングループの閉じ括弧も同じ理由で省略可能: 文字の途中での切断の多くは括弧内（フッターの最後の約 10 文字）に落ちる。
 *
 * バージョンの「中身」は footerVersion が検証する形に制限する（FOOTER_SPAN_RE と同じ扱い）。制限のない並びは、照合が成功した場合には括弧内で始まった
 * 切断の後の文章を省略可能な括弧に食べさせ、失敗した場合には指数的な空白の分割を列挙させた: バージョンのスパンが行上の後続のフッターを飲み込み、
 * かつ後ろの `\s*` と末尾の空白を分け合ったため、拒否されるフッターの並びがちょうど 1 通りに解析されなくなった。reviewFooter が MODEL_ID_MAX_CHARS を
 * 超える埋め込み値に書く上限付きの末尾 `…` は許す。正規の切り詰め済みフッターも偽造されたものと同様に除去されなければならない。
 */
export const REVIEW_FOOTER_RE =
  /\s*(?:_— (?:(?! via Qwen Code \/review)[^\n])* via Qwen Code \/review(?: \(v[A-Za-z0-9._+-]{0,200}…?\)?)?_?\s*)+$/;

/** The widest slice `stripReviewFooter` runs the strip regex over. （stripReviewFooter が除去の正規表現を適用する最大の末尾の幅。） */
const STRIP_TAIL_LIMIT = 8192;

/**
 * Strip trailing footers when present, and nothing else.
 *
 * Bounded twice, because the strip regex opens `\s*` under an unanchored
 * search, which scans quadratically on a long whitespace run — and these
 * bodies are model-written with no length cap (measured ~20 s at 80k
 * characters). The marker guard returns marker-less bodies unchanged
 * without running the regex at all, but it cannot help a body that CONTAINS
 * the marker: a quoted or truncated forged footer is the natural output of
 * the model loop this strip exists for, and the match still ran the
 * unanchored search over the whole body when no trailing footer matched
 * (probe-measured ~4× per doubling of the whitespace run). So the match
 * runs only over the last STRIP_TAIL_LIMIT characters — the regex is
 * `$`-anchored, so a match can only live at the tail, and one footer is
 * ~40 characters, which bounds the strip to a few hundred accumulated
 * footers, far past any real re-compose loop. Bounding at the last marker
 * occurrence does NOT work: the whitespace run sits after the last marker
 * line and stays inside that bound. Shared by both strip sites —
 * `compose-review`'s drafted entries and `submit`'s inline comments —
 * because one guard is one guard, and a second copy is how one site
 * eventually forgets it. The tail bound is the REGEX's: the blanking ahead
 * of it reads the whole body — a fence's state is only knowable from where
 * it opened — in one linear, block-only parse, a few milliseconds at
 * GitHub's 65,536-character comment cap.
 *
 * The match runs on the displayed projection — a comment or entity inside
 * the marker phrase cannot hide a trailing forged footer (or forge one:
 * the cut maps back to the original bytes) — and the projection of a
 * marker-less tail returns the body byte-identical without the regex.
 * Quoted code is blanked out of the projection first, for the reason
 * `blankQuotedCode` states; a body that cannot project the marker at all
 * returns before paying for that structural scan.
 *
 * 日本語
 * 末尾にフッターがあれば取り除き、それ以外は何もしない。
 *
 * 2 重に範囲を制限する。除去の正規表現は固定のない検索の下で `\s*` から始まり、長い空白の並びでは 2 乗の走査になるうえ、これらの本文は
 * モデルが書いたもので長さの上限がない（80k 文字で約 20 秒を計測）。マーカーのガードはマーカーのない本文を正規表現を走らせずにそのまま返すが、
 * マーカーを「含む」本文には役に立たない: 引用された、または切り詰められた偽造フッターは、この除去が対象とするモデルのループの自然な出力であり、
 * 末尾のフッターが一致しない場合も照合は本文全体に固定のない検索を走らせていた（検証では空白の並びが 2 倍になるごとに約 4 倍）。
 * そこで照合は最後の STRIP_TAIL_LIMIT 文字だけに対して行う: 正規表現は `$` に固定されているので一致は末尾にしか存在できず、フッター 1 つは約 40 文字なので、
 * 除去できるのは数百個の累積フッターまでとなり、実際の再構成ループをはるかに超える。最後のマーカーの位置で区切る方法は「うまくいかない」:
 * 空白の並びは最後のマーカー行の後にあり、その範囲内に残るからである。両方の除去箇所（compose-review の下書き項目と submit の行内コメント）で共有する。
 * ガードは 1 つなら 1 つであり、2 つ目のコピーはいずれ片方がそれを忘れる原因になる。末尾の制限は「正規表現」のものである: その前のマスク処理は
 * 本文全体を読む（フェンスの状態はそれが開いた場所からしか分からない）が、それは線形のブロック単位の解析 1 回で、GitHub のコメント上限 65,536 文字でも数ミリ秒である。
 *
 * 照合は表示上の射影に対して行う: マーカー句の中のコメントや文字参照は末尾の偽造フッターを隠せない（偽造もできない。切り取りは元のバイト列に
 * 戻して行う）。マーカーのない末尾の射影は、正規表現を使わずに本文をバイト単位で同一のまま返す。引用されたコードは、blankQuotedCode が述べる理由で
 * 先に射影から除いておく。マーカーをまったく射影できない本文は、その構造的な走査の費用を払う前に返る。
 */
export function stripReviewFooter(body: string): string {
  if (!canProjectFooterMarker(body)) return body;
  return stripTrailingFooter(body, blankQuotedCode(body));
}

/**
 * The trailing strip for ONE folded line — the shape the one-line channels
 * post: `compose-review`'s collapsed deferral titles, reroute records and
 * ingested entries, and `submit`'s relocated claim. A folded line carries
 * no block structure — the collapse flattened it — so a footer on it is
 * never the quotation `stripReviewFooter`'s blanking keeps: a fence
 * delimiter leading the line is posted text, not a code edge, and must
 * not blind the strip. Nor may an unterminated `<!--` the fold carried
 * onto the line: it is literal text on a single line (the projection's
 * `'literal'` reading), and the footer after it renders as prose.
 *
 * 日本語
 * 畳んだ「1 行」に対する末尾の除去。1 行チャネルが投稿する形: compose-review の折りたたんだ保留タイトル、経路変更の記録、取り込んだ項目、
 * そして submit が移動した主張。畳んだ行はブロック構造を持たない（折りたたみで平坦化された）ので、その上のフッターは stripReviewFooter のマスクが
 * 残す引用には決してならない: 行頭のフェンス区切りはコードの境界ではなく投稿されるテキストであり、除去を盲目にしてはならない。
 * 折りたたみがその行に運んだ閉じていない `<!--` も同様: 1 行の上では文字どおりのテキスト（射影の 'literal' の読み方）であり、その後のフッターは文章として表示される。
 */
export function stripReviewFooterLine(line: string): string {
  return stripTrailingFooter(line, line, 'literal');
}

/**
 * Whether the string can project the footer marker at all: the projection
 * assembles it only out of literal characters, entity decodes (which need
 * a literal `&`), or a dropped comment joining the halves a literal `<`
 * sits between. `/review`, not FOOTER_MARKER: re-wrapping can split the
 * phrase across a soft break, and only `/review` survives every split
 * point short of the word itself.
 *
 * 日本語
 * 文字列がそもそもフッターのマーカーを射影し得るか: 射影がそれを組み立てるのは、文字どおりの文字、文字参照のデコード（文字どおりの `&` が必要）、
 * または文字どおりの `<` が間にある 2 つの半分をつなぐ、取り除かれたコメントからだけである。FOOTER_MARKER ではなく `/review` で判定する:
 * 折り返しは句をソフト改行で分割し得て、語そのものの内部以外のどの分割点でも残るのは `/review` だけだからである。
 */
function canProjectFooterMarker(s: string): boolean {
  return s.includes('/review') || s.includes('&') || s.includes('<');
}

/**
 * The strip proper. `scanned` is `body` with its quoted code blanked — or
 * `body` itself — and the SAME length, so an index into the projection of
 * its tail is an index into the original bytes the cut slices.
 *
 * 日本語
 * 除去の本体。scanned は本文の引用コードをマスクしたもの（または本文そのもの）で長さが「同じ」なので、その末尾の射影への位置は、
 * 切り取る元のバイト列への位置でもある。
 */
function stripTrailingFooter(
  body: string,
  scanned: string,
  unclosedOpener: 'swallow' | 'literal' = 'swallow',
): string {
  const tail = scanned.slice(-STRIP_TAIL_LIMIT);
  const proj = projectInvisibles(tail, unclosedOpener);
  if (!proj.text.includes(FOOTER_MARKER)) return body;
  const m = REVIEW_FOOTER_RE.exec(proj.text);
  if (m === null) return body;
  const keep = proj.starts[m.index];
  return body.slice(0, body.length - tail.length + keep);
}

/**
 * The body's code lines blanked to same-length NULs — fenced and indented
 * code, fence delimiters included — in the one shape a trailing-anchored
 * strip can use: blanking is length-preserving, so the projection's index
 * map still points into the original bytes.
 *
 * Code content is a quotation. GitHub renders it literally, so it can
 * neither BE attribution nor hide any: unblanked, a `<!--` with no `-->`
 * quoted in a witness block (a review of an HTML marker quotes exactly
 * that) projects as a comment running to the END of the input and takes
 * the real trailing footer out of the projection with it — the strip then
 * sees no footer, leaves the model's own, and the canonical one lands
 * beside it as a second attribution line. The delimiters blank with the
 * content: GitHub renders neither them nor an opener's info string, and a
 * `<!--` lodged in the info string would blind the strip the same way.
 *
 * Scanned from the body's START, not from the tail the strip matches on: a
 * fence's state is only knowable from where it opened, and a tail cut
 * inside one reads its code as ordinary text. The scan is one linear pass,
 * so the tail bound the regex needs is untouched.
 *
 * 日本語
 * 本文のコード行（フェンスとインデントのコード。フェンスの区切りを含む）を同じ長さの NUL で塗りつぶしたもの。末尾に固定した除去が使える唯一の形:
 * 塗りつぶしは長さを保つので、射影の位置対応は元のバイト列を指し続ける。
 *
 * コードの内容は引用である。GitHub はそれを文字どおりに表示するので、帰属表示に「なる」ことも何かを隠すこともできない: 塗りつぶさないと、
 * 証人ブロックに引用された `-->` のない `<!--`（HTML マーカーのレビューはまさにそれを引用する）が入力の「最後まで」続くコメントとして射影され、
 * 本物の末尾のフッターを射影から一緒に消してしまう。すると除去はフッターを見つけられず、モデル自身のフッターを残し、正規のものがその横に
 * 2 つ目の帰属表示の行として付く。区切りも内容と一緒に塗りつぶす: GitHub は区切りも開始側の情報文字列も表示せず、情報文字列に入った `<!--` も同じように除去を盲目にするからである。
 *
 * 除去が照合する末尾からではなく、本文の「先頭から」走査する: フェンスの状態はそれが開いた場所からしか分からず、フェンスの内部で切った末尾は
 * そのコードを普通のテキストとして読んでしまう。走査は線形の 1 回なので、正規表現が必要とする末尾の制限には影響しない。
 */
function blankQuotedCode(body: string): string {
  const scanned = scanLines(body);
  if (!scanned.some(({ kind }) => kind === 'fence' || kind === 'code')) {
    return body;
  }
  const endings = body.match(LINE_ENDING_RE) ?? [];
  return scanned
    .map(
      ({ line, kind }, i) =>
        (kind === 'fence' || kind === 'code'
          ? '\u0000'.repeat(line.length)
          : line) + (endings[i] ?? ''),
    )
    .join('');
}

/**
 * Every CommonMark line ending — `\n`, `\r\n`, and a bare `\r`. The one
 * spelling for the scan and the blanking: both index lines the parser
 * counted under the same definition (it normalizes all three to one line
 * break), so a second spelling would misalign the two. Carries the `g`
 * flag; `.split()` clones the regex and `.match()` resets `lastIndex`, so
 * both are safe call sites.
 *
 * 日本語
 * CommonMark のすべての改行（`\n`、`\r\n`、単独の `\r`）。走査と塗りつぶしで使う唯一の綴り: どちらも、パーサーが同じ定義で数えた行を添字にする
 * （パーサーは 3 つすべてを 1 つの改行に正規化する）ので、別の綴りを使うと両者の位置がずれる。g フラグを持つ。.split() は正規表現を複製し、
 * .match() は lastIndex をリセットするので、どちらの呼び出し箇所も安全である。
 */
const LINE_ENDING_RE = /\r\n?|\n/g;

/**
 * The CommonMark classifier every line-aware strip reads. `html: true` is
 * load-bearing: with raw-HTML blocks parsed as paragraphs instead, a fence
 * delimiter inside `<div>…</div>` would open code state GitHub does not
 * render. Same construction as `audit-layers.ts`. Only `token.type` and
 * `token.map` are read, and the `block` core rule produces both — the
 * inline pass is pure cost, two orders of magnitude on hostile one-line
 * bodies (a 256 KiB run of `[` measured ~1 ms block-only, ~400 ms with the
 * inline pass; linear either way), so it is off. A test bounds the cost.
 *
 * 日本語
 * 行を考慮するすべての除去が読む CommonMark の分類器。`html: true` は重要: 生の HTML ブロックを段落として解析すると、`<div>…</div>` の中の
 * フェンス区切りが、GitHub が表示しないコード状態を開いてしまう。audit-layers.ts と同じ構成。読むのは token.type と token.map だけで、
 * どちらも block のコア規則が生成する。インラインの段階は純粋な費用で、悪意のある 1 行の本文では 2 桁の差がある（256 KiB の `[` の並びで、
 * ブロックのみ約 1 ms、インライン段階ありで約 400 ms。どちらも線形）ので無効にする。費用はテストで上限を設けている。
 *
 * 【補足】markdown-it は npm の Markdown パーサー。ここでは HTML を生成せず、parse() が返すトークン列（各トークンの type と、ソース上の行範囲 map）だけを使う。
 */
const BLOCK_PARSER = new MarkdownIt({ html: true });
BLOCK_PARSER.core.ruler.disable(['inline']);

/**
 * The top-level block kinds the CommonMark parser reads off a body, in
 * order, each with the source lines it spans — the skeleton the id stamp
 * compares before and after its insertion, on both projections (#9940
 * review, round 28). Block-only, like every other read of the parser here;
 * container contents are the container's own.
 *
 * 日本語
 * CommonMark パーサーが本文から読み取るトップレベルのブロックの種類を順に、それぞれが占めるソース行とともに返す。ID のスタンプが、
 * 挿入の前後で両方の射影について比較する骨格である（#9940 のレビュー、ラウンド 28）。ここでのパーサーの他の読み取りと同じくブロックのみで、
 * コンテナの中身はコンテナ自身のものとする。
 */
export function blockSkeleton(
  body: string,
): Array<{ kind: string; text: string }> {
  const lines = body.split(LINE_ENDING_RE);
  return BLOCK_PARSER.parse(body, {})
    .filter(
      (t) =>
        t.level === 0 &&
        t.nesting !== -1 &&
        t.type !== 'inline' &&
        t.map !== null,
    )
    .map((t) => ({
      kind: t.type,
      text: lines.slice(t.map![0], t.map![1]).join('\n'),
    }));
}

/** The blockquote prefix a line can carry, at any nesting depth. （行が持ち得る、任意の入れ子の深さの引用ブロックの接頭辞。） */
export const QUOTE_PREFIX_RE = /^[ \t]{0,3}(?:>[ \t]*)+/;

/** Structural classes a line falls into. （行が属する構造上の分類。） */
type LineKind =
  | 'text' // ordinary line — a strip's map applies （通常の行。除去のマップが適用される。）
  | 'html' // tag-based HTML-block content — mapped: renders VISIBLY on GitHub （タグによる HTML ブロックの内容。マップを適用する: GitHub で「可視」に表示されるため。）
  | 'fence' // fenced-code line, delimiters included — kept (a quotation) （フェンスコードの行。区切りを含む。そのまま残す（引用）。）
  | 'code'; // indented-code content — kept (a quotation) （インデントコードの内容。そのまま残す（引用）。）

interface ScannedLine {
  /** The line as written, blockquote prefix included. （書かれたままの行。引用ブロックの接頭辞を含む。） */
  line: string;
  kind: LineKind;
  /** The blockquote nesting depth of the line. （その行の引用ブロックの入れ子の深さ。） */
  depth: number;
  /** The line's content after its blockquote prefix. （引用ブロックの接頭辞を除いた行の内容。） */
  content: string;
}

/**
 * One structural pass over the body, shared by every line-aware strip and
 * the blanking: which lines GitHub renders as code (the quotations the
 * maps keep and the blanking hides), which as visible HTML-block content,
 * and which as ordinary text the maps apply to — classified identically
 * everywhere.
 *
 * The classification is the CommonMark parser's token map, not a hand
 * model of the block grammar. The scan this replaced tracked fences and
 * HTML blocks itself and disagreed with the renderers on lazy continuation
 * (an indented line right after a paragraph line is prose, not code), on
 * list content indents and tab stops, and on fence delimiters inside a
 * raw-HTML block — each disagreement kept a forged footer the render
 * showed, or hid one it rendered as code. A fence token's map covers its
 * delimiters too, so they classify with their content. Blockquotes and
 * list items are the parser's containers: a `> ```` quotation of an earlier
 * round's comment (`quoteBlock` in pr-context) is code at its depth.
 *
 * Tag-based HTML blocks (`<div>`, `<details>`, `<pre>` …) render their
 * content visibly, so it maps like text — the one droppable quotation kind
 * — and is what the marker-exposure gate counts. The raw kinds (a comment,
 * PI, declaration or CDATA block) render nothing; they were never modeled
 * and classify as text, where the projection's own comment handling
 * applies.
 *
 * Blockquote-wrapped lines keep their prefix on `line`, their content on
 * `content`, and their prefix depth on `depth`: the maps match quoted
 * shapes at any depth, and a paragraph run ends where the depth changes.
 *
 * Splits on every CommonMark line ending — `\n`, `\r\n`, and a bare
 * `\r`: the parser normalizes all three to one line break, so its map and
 * this split stay aligned, and the CR twins of these bodies classify like
 * the LF ones.
 *
 * 日本語
 * 本文に対する 1 回の構造的な走査。行を考慮するすべての除去と塗りつぶしで共有する: GitHub がどの行をコードとして表示するか（マップが残し、
 * 塗りつぶしが隠す引用）、どれを可視の HTML ブロックの内容として、どれをマップが適用される普通のテキストとして表示するかを、どこでも同じに分類する。
 *
 * 分類は CommonMark パーサーのトークンの map であり、ブロック文法を手でモデル化したものではない。これが置き換えた走査はフェンスと HTML ブロックを
 * 自前で追跡しており、遅延継続（段落の行の直後のインデントされた行はコードではなく文章）、リストの内容のインデントとタブ位置、生の HTML ブロック内の
 * フェンス区切りについて表示側と食い違っていた。食い違いのたびに、表示に現れる偽造フッターが残るか、コードとして表示されるものが隠れた。
 * フェンスのトークンの map は区切りも含むので、区切りは内容と一緒に分類される。引用ブロックとリスト項目はパーサーのコンテナである:
 * 以前のラウンドのコメントの `> ```` 引用（pr-context の quoteBlock）は、その深さでのコードである。
 *
 * タグによる HTML ブロック（`<div>`、`<details>`、`<pre>` …）は内容を可視に表示するので、テキストと同じくマップする（取り除ける唯一の引用の種類）。
 * マーカー露出のゲートが数えるのもこれである。生の種類（コメント、処理命令、宣言、CDATA ブロック）は何も表示しない。それらはモデル化しておらず
 * テキストに分類され、そこで射影自身のコメント処理が適用される。
 *
 * 引用ブロックで包まれた行は、接頭辞を line に、内容を content に、接頭辞の深さを depth に保持する: マップは任意の深さの引用された形に一致し、
 * 段落の並びは深さが変わるところで終わる。
 *
 * CommonMark のすべての改行（`\n`、`\r\n`、単独の `\r`）で分割する: パーサーは 3 つすべてを 1 つの改行に正規化するので、その map とこの分割は
 * 揃ったままになり、これらの本文の CR 版も LF 版と同じに分類される。
 */
function scanLines(body: string): ScannedLine[] {
  const lines = body.split(LINE_ENDING_RE);
  const kinds: LineKind[] = new Array<LineKind>(lines.length).fill('text');
  for (const token of BLOCK_PARSER.parse(body, {})) {
    if (token.map === null) continue;
    let kind: LineKind;
    if (token.type === 'fence') kind = 'fence';
    else if (token.type === 'code_block') kind = 'code';
    else if (token.type === 'html_block') {
      // A block opens at its first `<`, past any container prefix. Only a
      // tag opens the visible kind; `<!--`, `<?`, `<!X` and `<![CDATA[`
      // open the render-nothing kinds, which stay text.
      // 日本語
      // ブロックは、コンテナの接頭辞の後の最初の `<` で開く。可視の種類を開くのはタグだけで、`<!--`、`<?`、`<!X`、`<![CDATA[` は
      // 何も表示しない種類を開き、それらはテキストのまま残る。
      const opener = lines[token.map[0]];
      if (!/^<[A-Za-z/]/.test(opener.slice(Math.max(opener.indexOf('<'), 0)))) {
        continue;
      }
      kind = 'html';
    } else continue;
    for (let l = token.map[0]; l < token.map[1]; l += 1) kinds[l] = kind;
  }
  return lines.map((line, i) => {
    const quote = QUOTE_PREFIX_RE.exec(line);
    const depth = quote === null ? 0 : quote[0].split('>').length - 1;
    const content = quote === null ? line : line.slice(quote[0].length);
    return { line, kind: kinds[i], depth, content };
  });
}

/**
 * Line-map shared by the anywhere-strips: `map` returns the replacement
 * line, or null to drop it. Fenced code (delimiters included) and indented
 * code are quotations — kept verbatim; HTML-block CONTENT renders visibly,
 * so it maps like text. A body where nothing changed is returned
 * byte-identical.
 *
 * 日本語
 * どこでも除去する処理が共有する行マップ: map は置き換え後の行を返すか、行を落とすなら null を返す。フェンスコード（区切りを含む）と
 * インデントコードは引用で、そのまま残す。HTML ブロックの「内容」は可視に表示されるので、テキストと同じくマップする。何も変わらなかった本文は
 * バイト単位で同一のまま返す。
 *
 * 【補足】map 引数は「行 → 置換後の行 | null」の関数（Java の Function<String, String> に近いが、null で削除を表す）。
 */
function mapLinesAware(
  body: string,
  map: (line: string) => string | null,
): string {
  let changed = false;
  const out: string[] = [];
  // Junctions into `out` (the index a dropped line's gap lands at) where a
  // line was dropped.
  // 日本語
  // 行が落とされた out への接合点（落とした行の隙間が来る位置）。
  const drops = new Set<number>();
  // Drops of HTML-block CONTENT lines: the one droppable quotation kind.
  // Their junctions land inside the quotation the scan keeps verbatim (or
  // at its edge), so the collapse must never touch the blank runs around
  // them — those blanks belong to the quotation and render.
  // 日本語
  // HTML ブロックの「内容」の行の削除: 取り除ける唯一の引用の種類。その接合点は走査がそのまま残す引用の中（またはその縁）に来るので、
  // 折りたたみはその周りの空行の並びに決して触れてはならない。それらの空行は引用に属し、表示されるからである。
  const quotedDrops = new Set<number>();
  for (const { line, kind } of scanLines(body)) {
    if (kind !== 'text' && kind !== 'html') {
      out.push(line);
      continue;
    }
    const mapped = map(line);
    if (mapped === null) {
      changed = true;
      drops.add(out.length);
      if (kind === 'html') quotedDrops.add(out.length);
      continue;
    }
    if (mapped !== line) changed = true;
    out.push(mapped);
  }
  if (!changed) return body;
  if (drops.size === 0) return out.join('\n');
  // A drop collapses the blank run it lands in to at most one blank line
  // (and removes it at the edges); every other run stays byte-identical —
  // a global collapse deleted blank lines inside the fenced/indented code
  // and <pre> quotations this scan keeps verbatim. A run touching a
  // quoted drop stays byte-identical too, for the reason above.
  // 日本語
  // 削除は、それが来た空行の並びを最大 1 行の空行に畳む（端では取り除く）。他のすべての並びはバイト単位で同一のまま: 全体での折りたたみは、
  // この走査がそのまま残すフェンス/インデントのコードや <pre> の引用の中の空行を削除してしまった。引用内の削除に触れる並びも、上の理由で同一のまま残す。
  const runHas = (set: Set<number>, from: number, to: number): boolean => {
    for (let p = from; p <= to; p += 1) {
      if (set.has(p)) return true;
    }
    return false;
  };
  const collapsible = (from: number, to: number): boolean =>
    runHas(drops, from, to) && !runHas(quotedDrops, from, to);
  const nonEmpty: number[] = [];
  out.forEach((l, i) => {
    if (l !== '') nonEmpty.push(i);
  });
  if (nonEmpty.length === 0) return '';
  const pieces: string[] = [];
  const first = nonEmpty[0]!;
  pieces.push(collapsible(0, first) ? '' : '\n'.repeat(first));
  for (let k = 0; k + 1 < nonEmpty.length; k += 1) {
    const a = nonEmpty[k]!;
    const b = nonEmpty[k + 1]!;
    pieces.push(out[a]!);
    pieces.push(
      collapsible(a + 1, b) && b - a > 2 ? '\n\n' : '\n'.repeat(b - a),
    );
  }
  const last = nonEmpty[nonEmpty.length - 1]!;
  pieces.push(out[last]!);
  pieces.push(
    collapsible(last + 1, out.length) ? '' : '\n'.repeat(out.length - 1 - last),
  );
  return pieces.join('');
}

/** A title on its own line, continuing a link reference definition. （リンク参照定義の続きとして、独立した行に置かれたタイトル。） */
const LINK_REF_TITLE_RE = /^[ \t]*(?:"[^"]*"|'[^']*'|\([^)]*\))[ \t]*$/;

/**
 * How many lines starting at `lines[i]` form one link reference definition
 * — 0 when the line is not one. CommonMark: `[label]:`, then a destination
 * (`<…>` or a run without whitespace or `<`), then at most one quoted or
 * parenthesized title on the same line or the NEXT. A destination followed
 * by bare prose is no definition — CommonMark re-parses it as a VISIBLE
 * paragraph, so dropping it would erase real content.
 *
 * 日本語
 * lines[i] から始まる何行が 1 つのリンク参照定義を成すか。その行が定義でなければ 0。CommonMark: `[label]:`、次に宛先（`<…>` または空白と `<` を
 * 含まない並び）、そして同じ行か「次の」行に、引用符か括弧で囲んだタイトルが最大 1 つ。宛先の後に素の文章が続くものは定義ではない:
 * CommonMark はそれを「可視の」段落として解析し直すので、それを落とすと実際の内容を消してしまう。
 */
function linkRefDefLines(lines: string[], i: number): number {
  const m = /^[ \t]{0,3}\[[^\n[\]]+\]:[ \t]*(.*)$/.exec(lines[i]!);
  if (m === null) return 0;
  let rest = m[1]!;
  if (rest.startsWith('<')) {
    const close = rest.indexOf('>');
    if (close === -1) return 0;
    rest = rest.slice(close + 1);
  } else {
    const dest = /^[^\s<]+/.exec(rest);
    if (dest === null) return 0;
    rest = rest.slice(dest[0].length);
  }
  rest = rest.replace(/^[ \t]+/, '');
  if (rest === '') {
    return i + 1 < lines.length && LINK_REF_TITLE_RE.test(lines[i + 1]!)
      ? 2
      : 1;
  }
  return LINK_REF_TITLE_RE.test(rest) ? 1 : 0;
}

/**
 * Whether what remains would render as NOTHING on GitHub. Whitespace,
 * format characters (Cf, e.g. zero-width spaces — `.trim()` does not see
 * them), HTML comments — terminated or not: an unclosed `<!--` runs to the
 * end of the input and swallows the marker this post would append — the
 * sanitizer-dropped raw-HTML blocks (script/style, `<?…?>`, `<!DOCTYPE …>`),
 * the entities decoding to nothing visible (the no-break, space, and
 * named-invisible families), empty elements, void tags, empty links (an
 * empty-alt IMAGE still renders its `<img>`), blockquote-punctuation-only
 * lines, link reference definitions — validated, with a title-continuation
 * line consumed — hollowed fence delimiters, and forged-footer lines are
 * not content. The emptiness gates must project through this before
 * comparing to '', or a scaffolded-but-invisible comment posts, counts
 * toward the verdict, and re-promotes as an unanswerable blocker. This is a
 * judgment projection, not a sanitizer, so it is deliberately fence-blind: a
 * quotation of scaffolding is still not a finding.
 *
 * Two further blind spots are DECISIONS, not gaps, and both were measured
 * against cmark-gfm and an HTML parser before being left alone (#9940
 * review, round 12 reverse audit):
 *
 * FOLDS. A body whose prose sits inside a `<details>` renders as a
 * collapsed triangle — one click from readable, not invisible — and an arm
 * that deleted the fold's content would delete a quoted `` `<details>` ``
 * too, which is the shape a review OF THIS FILE writes. That trade loses a
 * real finding to catch a readable one, so a fold that hides an inline
 * comment's whole text posts, and counts.
 *
 * BLOCK CONTEXT. The `<!` and `<?` arms hide the same span wherever the
 * opener stands, though the renderer does not: mid-line a `<?` without its
 * `?>` forms nothing and its characters are VISIBLE, while at a line's
 * content start it is an HTML block. Splitting the two BY HAND was tried
 * and REVERTED. Measured on a prose-weighted corpus of 30 000 bodies: the
 * split alone traded 121 → 116 bodies wrongly called empty for 1426 → 1730
 * wrongly called visible, and teaching it the container prefixes (so
 * `><?…` reads as a block) then needs the container's EXTENT as well —
 * without that, bodies wrongly called EMPTY went 121 → 3594. (A one-off
 * corpus, not kept: the numbers are the shape of the trade, not a
 * benchmark to re-run.)
 *
 * The parse is not what stops it, and neither is the parser. `BLOCK_PARSER`
 * ABOVE hands every BLOCK token its line span, and this path already pays
 * for a run of it: `stripReviewFooter` opens `canProjectFooterMarker` on a
 * `<`, which every body these arms judge carries by construction, and
 * reaches `scanLines`. So the parse is already in the bill — on the body
 * shapes these arms fire on, adding one costs about what this leg already
 * spends in `stripReviewFooter`, and the two move together across shapes
 * (a directional measurement, not a benchmark: the absolute figures swing
 * more than twentyfold with the body's structure).
 *
 * What stops it is the PROJECTION. `scanLines` flattens `token.map` into a
 * per-line kind and returns `{line, kind, depth, content}` — the extent is
 * discarded, and `depth` counts block-quote markers only, so a list item
 * reads 0. Extent is the exact fact the numbers above say the split needs:
 * a container prefix tells you an opener is at a line's content start, and
 * only the container's END tells you how far the block it opens reaches.
 * So the arms stay position-blind until something here surfaces that, and
 * the price is the `&nbsp;<?x>` miscall pinned in the tests.
 *
 * 日本語
 * 残ったものが GitHub 上で「何も」表示しないか。空白、書式文字（Cf。例えばゼロ幅スペース。.trim() はこれを見ない）、HTML コメント（閉じていてもいなくても:
 * 閉じていない `<!--` は入力の最後まで続き、この投稿が付けるマーカーを飲み込む）、サニタイザーが取り除く生の HTML ブロック（script/style、`<?…?>`、
 * `<!DOCTYPE …>`）、何も見えないものにデコードされる文字参照（ノーブレーク、空白、名前付きの不可視の系統）、空の要素、void タグ、空のリンク
 * （alt が空の「画像」はそれでも `<img>` を表示する）、引用ブロックの記号だけの行、リンク参照定義（検証済みで、タイトルの継続行も消費する）、
 * 中身のないフェンス区切り、偽造フッターの行は内容ではない。空かどうかのゲートは '' と比較する前にこの射影を通さなければならず、さもないと
 * 骨組みだけで不可視のコメントが投稿され、判定に数えられ、答えようのないブロッカーとして再昇格される。これは判定用の射影であってサニタイザーではないので、
 * 意図的にフェンスを考慮しない: 骨組みの引用もやはり指摘ではない。
 *
 * さらに 2 つの盲点は欠落ではなく「判断」であり、どちらも放置する前に cmark-gfm と HTML パーサーに対して計測した（#9940 のレビュー、ラウンド 12 の逆監査）:
 *
 * 折りたたみ（FOLDS）。文章が `<details>` の中にある本文は、折りたたまれた三角形として表示される。読めるまでワンクリックで、不可視ではない。
 * 折りたたみの内容を消す処理は、引用された `` `<details>` ``（このファイル「の」レビューが書く形）も消してしまう。そのトレードオフは読める指摘を捕まえるために
 * 本物の指摘を失うので、行内コメントの全文を隠す折りたたみも投稿され、数えられる。
 *
 * ブロックの文脈（BLOCK CONTEXT）。`<!` と `<?` の処理は、開始がどこにあっても同じ範囲を隠すが、表示側はそうではない: 行の途中では `?>` のない `<?` は
 * 何も構成せず文字が「可視」だが、行の内容の先頭では HTML ブロックになる。両者を「手で」分ける方法を試し、元に戻した。文章中心の 30,000 本文のコーパスで
 * 計測すると、分割だけで、誤って空と判定した本文が 121 → 116 になる代わりに、誤って可視と判定した本文が 1426 → 1730 になった。さらにコンテナの接頭辞を
 * 教える（`><?…` をブロックと読む）と、コンテナの「範囲」も必要になり、それなしでは誤って空と判定した本文が 121 → 3594 になった（一度きりのコーパスで保存していない:
 * 数値はトレードオフの形を示すもので、再実行するベンチマークではない）。
 *
 * それを止めているのは解析でもパーサーでもない。上の BLOCK_PARSER はすべてのブロックトークンに行範囲を渡し、この経路は既にその実行の費用を払っている:
 * stripReviewFooter は `<` で canProjectFooterMarker を開き（これらの処理が判定する本文は構造上すべて `<` を含む）、scanLines に到達する。
 * つまり解析は既に請求書に入っている。これらの処理が発火する本文の形では、もう 1 回加える費用はこの経路が既に stripReviewFooter で使う量とほぼ同じで、
 * 両者は形をまたいで一緒に動く（方向を見る計測でベンチマークではない: 絶対値は本文の構造によって 20 倍以上変動する）。
 *
 * 止めているのは「射影」である。scanLines は token.map を行ごとの種類に平坦化して `{line, kind, depth, content}` を返す: 範囲は捨てられ、depth は
 * 引用ブロックの記号だけを数えるので、リスト項目は 0 と読む。範囲こそ、上の数値が分割に必要だと言っている事実そのもの: コンテナの接頭辞は開始が
 * 行の内容の先頭にあることを教えるが、それが開くブロックがどこまで届くかを教えるのはコンテナの「終わり」だけである。そのため、ここで何かがそれを
 * 表に出すまで処理は位置を考慮しないままで、その代償はテストで固定した `&nbsp;<?x>` の誤判定である。
 *
 * 【補足】このコメントブロックは内容上 rendersAsNothing()（下の方にある公開関数）の説明であり、直後の stripBangSpans の説明ではない（配置だけが離れている）。
 */
/**
 * The `<!` family and `<?`, taken as ONE left-to-right decision.
 *
 * Written as a scan rather than a regex alternation: with no end-of-input
 * alternative the alternation retries at every later `<`, and an entry of
 * repeated unterminated `<![CDATA[` took nineteen seconds at 720 kB — this
 * projection runs TWICE per entry and once per inline comment body, on text
 * a model writes with no length bound (#9940 review, round 31 reverse
 * audit). A terminator absent from one position is absent from every later
 * one, so one failed search per kind is all the scan ever does.
 *
 * 日本語
 * `<!` の系統と `<?` を、左から右への「1 つの」判断として扱う。
 *
 * 正規表現の選択（alternation）ではなく走査として書く: 入力の終わりの選択肢がないと、選択は後続のすべての `<` で再試行し、閉じていない `<![CDATA[` を
 * 繰り返した項目は 720 kB で 19 秒かかった。この射影は項目ごとに 2 回、行内コメントの本文ごとに 1 回、モデルが長さの制限なしに書くテキストに対して実行される
 * （#9940 のレビュー、ラウンド 31 の逆監査）。ある位置に存在しない終端は、それ以降のすべての位置にも存在しないので、走査が行うのは種類ごとに失敗した検索 1 回だけである。
 *
 * 【補足】noCommentEnd / noGt は「この先に終端がない」と一度分かったら以降の検索を省くためのフラグ（線形時間を保証する）。
 */
function stripBangSpans(text: string): string {
  let out = '';
  let at = 0;
  let i = text.indexOf('<');
  let noCommentEnd = false;
  let noGt = false;
  while (i !== -1) {
    let end = -1;
    if (text.startsWith('<!-->', i)) end = i + 5;
    else if (text.startsWith('<!--->', i)) end = i + 6;
    else if (text.startsWith('<!--', i)) {
      if (!noCommentEnd) {
        const plain = text.indexOf('-->', i + 4);
        const bang = text.indexOf('--!>', i + 4);
        if (plain === -1 && bang === -1) noCommentEnd = true;
        else if (bang !== -1 && (plain === -1 || bang < plain)) end = bang + 4;
        else end = plain + 3;
      }
    } else if (
      text.startsWith('<?', i) ||
      text.startsWith('<![CDATA[', i) ||
      /^<![A-Z]+[ \t\n\v\f\r]/.test(text.slice(i))
    ) {
      if (!noGt) {
        const gt = text.indexOf('>', i + 2);
        if (gt === -1) noGt = true;
        else end = gt + 1;
      }
    }
    if (end === -1) {
      i = text.indexOf('<', i + 1);
      continue;
    }
    out += text.slice(at, i);
    at = end;
    i = text.indexOf('<', end);
  }
  return out + text.slice(at);
}

/**
 * Characters a reader cannot see: whitespace of every width (`\s` already
 * covers `\p{Zs}`), the format characters, and the C0/C1 controls — a
 * control is never a glyph, and `&#28;`…`&#31;` and `&#133;` were being
 * called visible (#9940 review, round 31 reverse audit).
 *
 * 日本語
 * 読み手に見えない文字: あらゆる幅の空白（`\s` は既に `\p{Zs}` を含む）、書式文字、C0/C1 制御文字。制御文字は決して字形にならず、
 * `&#28;`…`&#31;` と `&#133;` が可視と判定されていた（#9940 のレビュー、ラウンド 31 の逆監査）。
 * 【補足】`u` フラグは Unicode モード。`\p{Cf}` のような Unicode プロパティ指定に必要（Java の `\p{Cf}` と同様）。
 */
const INVISIBLE_ONLY_RE = /^[\s\p{Cf}\p{Cc}]*$/u;

/**
 * The HTML5 named references whose value is invisible — derived from the
 * entity table, not curated, so the set cannot drift from what a renderer
 * decodes. Case is significant: `&nbsp;` is a space and `&NBSP;` is the
 * five characters a reader sees.
 *
 * 日本語
 * 値が不可視である HTML5 の名前付き文字参照。手で選んだものではなく文字参照の表から導出したので、表示側がデコードするものとずれることはない。
 * 大文字小文字は区別される: `&nbsp;` は空白だが、`&NBSP;` は読み手に見える 5 文字である。
 */
const INVISIBLE_ENTITY_NAMES = new Set([
  'ApplyFunction',
  'InvisibleComma',
  'InvisibleTimes',
  'MediumSpace',
  'NegativeMediumSpace',
  'NegativeThickSpace',
  'NegativeThinSpace',
  'NegativeVeryThinSpace',
  'NewLine',
  'NoBreak',
  'NonBreakingSpace',
  'Tab',
  'ThickSpace',
  'ThinSpace',
  'VeryThinSpace',
  'ZeroWidthSpace',
  'af',
  'emsp',
  'emsp13',
  'emsp14',
  'ensp',
  'hairsp',
  'ic',
  'it',
  'lrm',
  'nbsp',
  'numsp',
  'puncsp',
  'rlm',
  'shy',
  'thinsp',
  'zwj',
  'zwnj',
]);

/** Whether an entity reference's body decodes to nothing a reader sees. （文字参照の本体が、読み手に見えないものにデコードされるか。） */
function invisibleEntity(ref: string): boolean {
  if (ref[0] !== '#') return INVISIBLE_ENTITY_NAMES.has(ref);
  const code =
    ref[1] === 'x' || ref[1] === 'X'
      ? Number.parseInt(ref.slice(2), 16)
      : Number.parseInt(ref.slice(1), 10);
  // Out of range, NUL and the lone surrogates all decode to U+FFFD, which
  // a reader sees.
  // 日本語
  // 範囲外、NUL、単独のサロゲートはすべて U+FFFD にデコードされ、それは読み手に見える。
  if (!Number.isSafeInteger(code) || code < 1 || code > 0x10ffff) return false;
  if (code >= 0xd800 && code <= 0xdfff) return false;
  return INVISIBLE_ONLY_RE.test(String.fromCodePoint(code));
}

// 【補足】本文が GitHub 上で何も表示しないかを判定する公開関数（説明は上の stripBangSpans の前にある長い doc コメント）。
// 処理手順: (1) `<!`/`<?` 系の範囲を除く → (2) 行頭から閉じない開始があれば末尾まで除く → (3) 書式文字を除く → (4) 不可視の文字参照を除く →
// (5) 空リンク・void タグを除く → (6) 空の対要素を最大 4 回除く → (7) 行単位でフェンス区切り・偽造フッター・引用記号だけの行・リンク参照定義を除く →
// 残りが空白だけなら true。
export function rendersAsNothing(text: string): boolean {
  let stripped = text
    // The `<!` family and `<?` are ONE decision, taken left to right,
    // because that is how the HTML tokenizer takes it: at a `<!` it looks
    // for `--` (comment), `[CDATA[` and a DOCTYPE-shaped name, and
    // otherwise opens a BOGUS COMMENT that ends at the first `>`. Four
    // independent global passes take the decision four times and in the
    // wrong order — the comment pass ate the `>` that terminates a
    // declaration standing in FRONT of it, and the entry then read as
    // empty and `rendersAsNothingAtExit` threw the whole compose away.
    //
    // `<!-->` and `<!--->` close on their own dashes (HTML5 "abrupt
    // closing of empty comment") and a comment ALSO closes at `--!>`
    // (HTML5 "comment end bang state"), so what follows any of the three
    // is VISIBLE. A declaration is `<!` + UPPERCASE letters + WHITESPACE —
    // derived exhaustively against cmark-gfm, which is what GitHub runs —
    // so `<!a x>`, `<!A1 x>` and `<!Ax>` are not declarations and the text
    // behind them is visible. A processing instruction and a CDATA section
    // hide only to the first `>`, not to their own `?>` / `]]>`, because
    // the markdown block hands the raw text to an HTML parser and the
    // bogus comment closes there (#9940 review, rounds 10 and 11 reverse
    // audits).
    //
    // 日本語
    // `<!` の系統と `<?` は、左から右に下す「1 つの」判断である。HTML のトークナイザーがそう扱うからである: `<!` では `--`（コメント）、`[CDATA[`、
    // DOCTYPE の形の名前を探し、それ以外は最初の `>` で終わる「偽のコメント（bogus comment）」を開く。独立した 4 回のグローバルな処理では判断を 4 回、
    // しかも誤った順序で下すことになる: コメントの処理が、その「前に」ある宣言を終わらせる `>` を食べてしまい、項目が空と読まれ、
    // rendersAsNothingAtExit が組み立て全体を捨てていた。
    //
    // `<!-->` と `<!--->` は自分のダッシュで閉じ（HTML5 の「空コメントの急な終了」）、コメントは `--!>` でも閉じる（HTML5 の「comment end bang state」）ので、
    // 3 つのいずれの後に続くものも「可視」である。宣言は `<!` + 大文字 + 空白（GitHub が動かしている cmark-gfm に対して網羅的に導出した）なので、
    // `<!a x>`、`<!A1 x>`、`<!Ax>` は宣言ではなく、その後のテキストは可視である。処理命令と CDATA セクションが隠すのは、自分の `?>` / `]]>` までではなく
    // 最初の `>` までである。Markdown のブロックは生のテキストを HTML パーサーに渡し、そこで偽のコメントが閉じるからである（#9940 のレビュー、ラウンド 10 と 11 の逆監査）。
    // 【補足】`.replace(/^[\s\S]*$/, stripBangSpans)` は文字列全体に一致させて、その全体を関数 stripBangSpans に渡すための書き方。
    .replace(/^[\s\S]*$/, stripBangSpans)
    // An opener left with no terminator runs to the END of the document —
    // but only from the START of a line, where it is an HTML BLOCK (types
    // 2, 3, 4 and 5). MID-LINE the same opener is an inline construct the
    // renderer refuses, so the text after it is visible and deleting it
    // threw the compose away (#9940 review, round 11 reverse audit).
    // 日本語
    // 終端のないまま残った開始は文書の「最後まで」続く。ただしそれは行の「先頭」からの場合だけで、そこでは HTML ブロック（種類 2、3、4、5）になる。
    // 行の「途中」の同じ開始は表示側が拒否するインライン構造なので、その後のテキストは可視であり、それを消すと組み立てを捨ててしまった（#9940 のレビュー、ラウンド 11 の逆監査）。
    .replace(
      /(?:^|\n) {0,3}<(?:!--|\?|!\[CDATA\[|![A-Z]+[ \t\n\v\f\r])[\s\S]*$/,
      '',
    )
    .replace(/\p{Cf}/gu, '')
    // Invisible entity references, DECIDED rather than listed. The hand
    // table named ten of the thirty-three HTML5 names and twelve of the
    // thirty-three numeric spellings that render nothing, so `&Tab;`,
    // `&NewLine;`, `&#x2028;` and twenty more posted a Critical with no
    // visible content at all — counted toward the verdict and re-promoted
    // as an unanswerable blocker, which is the whole point of this
    // projection (#9940 review, round 31 reverse audit). It also matched
    // case-INSENSITIVELY, and named references are case-sensitive:
    // `&NBSP;` is literal text a reader sees, and deleting it read a
    // visible body as empty.
    // 日本語
    // 不可視の文字参照は、列挙ではなく「判定」で扱う。手作りの表は、何も表示しない 33 の HTML5 の名前のうち 10、33 の数値表記のうち 12 しか挙げていなかったので、
    // `&Tab;`、`&NewLine;`、`&#x2028;` など 20 以上が、可視の内容のまったくない Critical を投稿させていた。それは判定に数えられ、答えようのないブロッカーとして
    // 再昇格される。まさにこの射影が防ぐべきことである（#9940 のレビュー、ラウンド 31 の逆監査）。しかも大文字小文字を区別せずに照合していたが、
    // 名前付き参照は大文字小文字を区別する: `&NBSP;` は読み手に見える文字どおりのテキストで、それを消すと可視の本文を空と読んでしまった。
    .replace(
      // Wider than CommonMark's 7 digits / 6 hex digits: cmark-gfm decodes
      // `&#00000160;` past that bound, and the range check below is what
      // rejects an out-of-range code point.
      // 日本語
      // CommonMark の 10 進 7 桁 / 16 進 6 桁より広くとる: cmark-gfm はその上限を超えた `&#00000160;` もデコードし、範囲外の符号位置を拒否するのは下の範囲確認である。
      /&(#\d{1,10}|#[xX][0-9a-fA-F]{1,9}|[A-Za-z][A-Za-z0-9]{1,31});/g,
      (whole, ref: string) => (invisibleEntity(ref) ? '' : whole),
    )
    // Empty inline links render no pixels; an empty-alt image still
    // renders its <img> — only the link spelling is scaffolding.
    // 日本語
    // 空のインラインリンクは何も描画しない。alt が空の画像はそれでも <img> を表示するので、骨組みとみなすのはリンクの綴りだけ。
    .replace(/\[\]\([^()\n]*\)/g, '')
    // Void tags render nothing. （void タグは何も表示しない。）
    .replace(/<(?:br|hr|wbr)\b[^<>\n]*>/gi, '');
  // Empty paired elements — iterated, because hollowing the inside hollows
  // the wrapper. Capped: each pass is linear, and nesting deeper than the
  // cap fails OPEN (the body posts) instead of refusing real content.
  // 日本語
  // 空の対要素。内側を空にすると外側も空になるので繰り返す。上限付き: 各回は線形で、上限より深い入れ子は（実際の内容を拒否するのではなく）
  // 開いた側に倒れる（本文は投稿される）。
  for (let pass = 0; pass < 4; pass += 1) {
    const next = stripped.replace(
      /<([a-z][a-z0-9-]*)[^<>\n]*?>\s*<\/\1\s*>/gi,
      '',
    );
    if (next === stripped) break;
    stripped = next;
  }
  const kept: string[] = [];
  const lines = stripped.split(LINE_ENDING_RE);
  for (let i = 0; i < lines.length; i += 1) {
    const l = lines[i]!;
    if (/^[ \t]{0,3}(`{3,}|~{3,})[ \t]*\r?$/.test(l)) continue;
    if (FORGED_FOOTER_LINE_RE.test(l)) continue;
    // A line of nothing but blockquote punctuation. （引用ブロックの記号だけの行。）
    if (/^[ \t]{0,3}(?:>[ \t]*)+$/.test(l)) continue;
    // Link reference definitions never render — a link using one lives
    // elsewhere in the body and still counts as content.
    // 日本語
    // リンク参照定義は決して表示されない。それを使うリンクは本文の他の場所にあり、そちらは内容として数える。
    const consumed = linkRefDefLines(lines, i);
    if (consumed > 0) {
      i += consumed - 1;
      continue;
    }
    kept.push(l);
  }
  return kept.join('').trim() === '';
}

/**
 * Footer-shaped LINES anywhere in the body — the strip for the
 * attribution-off leg. `stripReviewFooter` is trailing-anchored on purpose:
 * a footer followed by ordinary text is the model looping on the same
 * comment, and under attribution-on the canonical footer that follows makes
 * the surviving forged line redundant-but-harmless. Under attribution-off
 * that surviving line is the ONLY attribution the post carries — the exact
 * signal the mode exists to remove — so it goes regardless of position.
 *
 * Whole lines only, matched per line after splitting — on the line's
 * DISPLAYED projection, so an invisible construct inside the marker phrase
 * (an HTML comment, an entity reference) cannot shield it — and matched
 * only after the structural scan: a line inside a code fence or indented as
 * a code block is a quotation (a re-review quoting an earlier round's
 * comment verbatim), not attribution. The closing `_` is optional — a
 * looping model truncates its forged footer mid-character, the case this
 * strip exists for. Lines longer than 400 characters are left alone (a
 * footer line is short; the cap bounds the per-line match). A body with no
 * footer-shaped line is returned byte-identical — no whitespace rewriting.
 *
 * 日本語
 * 本文のどこにあってもフッターの形をした「行」を取り除く。帰属表示 OFF の経路用の除去。stripReviewFooter は意図的に末尾に固定している:
 * フッターの後に普通のテキストが続くのは同じコメントでループするモデルであり、帰属表示 ON なら後に続く正規のフッターが、残った偽造行を
 * 冗長だが無害なものにする。帰属表示 OFF では、その残った行が投稿が持つ「唯一の」帰属表示であり、このモードが取り除くための信号そのものなので、
 * 位置に関係なく取り除く。
 *
 * 行全体だけを、分割後に行ごとに照合する。行の「表示上の」射影で照合するので、マーカー句の中の不可視の構造（HTML コメント、文字参照）では守れない。
 * また構造的な走査の後でだけ照合する: コードフェンスの中やコードブロックとしてインデントされた行は引用（以前のラウンドのコメントを逐語で引用する再レビュー）であり、
 * 帰属表示ではない。閉じの `_` は省略可能: ループするモデルは偽造フッターを文字の途中で切り詰め、それこそこの除去の対象である。400 文字より長い行は
 * そのままにする（フッター行は短い。上限は行ごとの照合の範囲を制限する）。フッターの形の行がない本文は、空白を書き換えずにバイト単位で同一のまま返す。
 */
const FORGED_FOOTER_LINE_RE =
  /^[ \t]{0,3}(?:>[ \t]*)?_— [^\n]{0,400} via Qwen Code \/review(?: \(v[^\n)]{0,200}\)?)?_?[ \t]*\r?$/;

// 【補足】上の doc コメントが説明する公開関数。FORGED_FOOTER_LINE_RE に一致する行を mapLinesAware で落とす。
export function stripForgedFooterLines(body: string): string {
  if (!body.includes('/review') && !body.includes('&')) return body;
  return mapLinesAware(body, (line) =>
    FORGED_FOOTER_LINE_RE.test(projectInvisibles(line).text) ? null : line,
  );
}

/**
 * Severity markers at the start of any PARAGRAPH, not just the body's —
 * `stripSeverityPrefix` handles the leading run, but a looping draft can
 * carry a second marker into a later paragraph (the shape a marker-line
 * strip exposes), and a visible `**[Suggestion]**` mid-body contradicts the
 * invisible marker the post carries. The allowance runs to any blockquote
 * depth, matching `stripCommentMarkerLines`: a quoted marker re-recognizes
 * and re-promotes exactly like an unquoted one — but the prefix is
 * captured and restored: only the marker run goes, a quotation stays
 * quoted, or line one of a multi-line quotation re-parents the earlier
 * round's words as this round's own prose. Quoted code is left alone, as
 * with the other strips.
 *
 * 日本語
 * 本文の先頭だけでなく、任意の「段落」の先頭にある重大度マーカー。stripSeverityPrefix は先頭の並びを扱うが、ループする下書きは 2 つ目のマーカーを
 * 後の段落に運ぶことがあり（マーカー行の除去が露出させる形）、本文の途中の可視の `**[Suggestion]**` は投稿が持つ不可視のマーカーと矛盾する。
 * 許容はどの深さの引用ブロックにも及び、stripCommentMarkerLines と一致する: 引用されたマーカーも引用されていないものとまったく同じく再認識・再昇格される。
 * ただし接頭辞はキャプチャして戻す: 取り除くのはマーカーの並びだけで、引用は引用のまま残る。さもないと、複数行の引用の 1 行目が、以前のラウンドの言葉を
 * このラウンド自身の文章として付け替えてしまう。引用されたコードは他の除去と同様にそのまま残す。
 */
// The whole stacked run, not one marker: a non-global single-marker match
// re-ran the full fixpoint chain per stacked marker — quadratic on
// model-written bodies whose rest defeats the strips' early bailouts.
// 日本語
// マーカー 1 つではなく、積み重なった並び全体を対象にする: グローバルでない単一マーカーの照合は、積み重なったマーカーごとに不動点の連鎖全体を
// 再実行し、残りの部分が除去の早期脱出を無効にするモデル作成の本文では 2 乗の計算量になった。
const PARAGRAPH_MARKER_RE =
  /^([ \t]{0,3}(?:>[ \t]*)*)(?:(?:\*\*\[Critical\]\*\*|\*\*\[Suggestion\]\*\*)[ \t]*[:：]?[ \t]*)+/;

export function stripParagraphMarkers(body: string): string {
  if (!body.includes('**[')) return body;
  return mapLinesAware(body, (line) => {
    const stripped = line.replace(PARAGRAPH_MARKER_RE, '$1');
    return stripped === line ? line : stripped;
  });
}

/**
 * The full attribution-off sanitation, iterated to a fixpoint: forged
 * footer lines, severity prefixes, bare marker lines, and footer spans
 * interleave arbitrarily in a looping model's draft (a marker line between
 * two prefixes stops a single prefix pass; a footer span ahead of a marker
 * defeats a marker-first chain), and only a chain that keeps running until
 * nothing changes posts none of them. Every attribution-off leg — submit's
 * post transform and gate, compose's body lists, the ledger titles — goes
 * through here so the sites cannot drift.
 *
 * Comment grammar is deliberately NOT neutralized in this chain, even
 * though a forged footer wrapped in an HTML comment slips past every strip
 * above (they match the displayed projection, which drops the comment
 * whole). The chain is shared with submit's inline-comment transform,
 * whose contract keeps a quoted marker MENTION verbatim, and with the
 * ledger's id read, which steps over a leading comment as render-nothing
 * residue — a strip here turned both into visible words. The verbatim
 * body exits neutralize the grammar BEFORE calling in (`quotedProse` in
 * compose-review), where the wrapped footer then strips like any other.
 *
 * 日本語
 * 帰属表示 OFF の浄化の全体を、不動点（何も変わらなくなる状態）まで繰り返す: 偽造フッター行、重大度の接頭辞、単独のマーカー行、フッタースパンは、
 * ループするモデルの下書きで任意に入り混じる（2 つの接頭辞の間のマーカー行は 1 回の接頭辞処理を止め、マーカーより前のフッタースパンはマーカー優先の連鎖を
 * 破る）ので、何も変わらなくなるまで動き続ける連鎖だけが、それらを 1 つも投稿しない。帰属表示 OFF のすべての経路（submit の投稿時変換とゲート、
 * compose の本文の一覧、台帳のタイトル）はここを通るので、箇所ごとにずれることはない。
 *
 * コメントの文法は、この連鎖では意図的に無害化「しない」。HTML コメントで包んだ偽造フッターは上のすべての除去をすり抜ける（それらは表示上の射影で照合し、
 * 射影はコメントを丸ごと落とす）にもかかわらずである。この連鎖は、引用されたマーカーの「言及」を逐語で残すことを契約とする submit の行内コメント変換や、
 * 先頭のコメントを何も表示しない残りとして飛ばす台帳の ID 読み取りと共有されており、ここで除去すると両方で可視の単語になってしまった。
 * 逐語の本文の出口は、呼び出す「前に」文法を無害化し（compose-review の quotedProse）、そこで包まれたフッターは他と同様に除去される。
 *
 * 【補足】for (;;) は無限ループ。1 周の処理結果が入力と同一になった時点で return する（不動点反復）。【推測】各除去は文字を取り除く方向にしか働かないため、有限回で停止する想定。
 */
export function stripForUnattributedPost(body: string): string {
  let current = body;
  for (;;) {
    const next = stripFooterSpans(
      stripParagraphMarkers(
        stripCommentMarkerLines(
          stripSeverityPrefix(stripForgedFooterLines(current)),
        ),
      ),
    );
    if (next === current) return current;
    current = next;
  }
}

/**
 * A modelId the footer can interpolate. The footer is one line, and the
 * strip regex anchors on the marker: a modelId carrying a newline or the
 * marker itself builds a footer the strip cannot remove on a second pass, so
 * a re-compose loop would accumulate attribution lines instead of
 * normalizing to one.
 *
 * 日本語
 * フッターに埋め込めるモデル ID か。フッターは 1 行で、除去の正規表現はマーカーを手がかりにする: 改行やマーカーそのものを含むモデル ID は、
 * 2 回目の処理で除去できないフッターを作るので、再構成のループは 1 つに正規化される代わりに帰属表示の行を積み重ねてしまう。
 */
export function isFooterSafeModelId(modelId: string): boolean {
  // U+2028 and U+2029 too: the readers' footer tail names them (they are
  // display line breaks, and the `by` clause and the census filter both
  // name them), so a modelId carrying one built a CANONICAL ruling note
  // that neither this module's matcher nor the autofix census accepts —
  // the note is re-posted every round and the loop never converges. The
  // writer's gate and the readers' class have to be the same set (#9940
  // review, round 31 reverse audit).
  // 日本語
  // U+2028 と U+2029 も対象: 読み手のフッター末尾はそれらを挙げている（表示上の改行であり、by の節も集計のフィルターもそれらを挙げる）ので、
  // それを含むモデル ID は、このモジュールの照合器も autofix の集計も受け付けない「正規の」判定注記を作ってしまった。注記は毎ラウンド再投稿され、
  // ループは収束しない。書き手のゲートと読み手のクラスは同じ集合でなければならない（#9940 のレビュー、ラウンド 31 の逆監査）。
  return (
    !/[\n\r\u2028\u2029]/.test(modelId) && !modelId.includes(FOOTER_MARKER)
  );
}

/** The shape of a version the footer can carry. （フッターが運べるバージョンの形。） */
const FOOTER_VERSION_RE = /^[A-Za-z0-9._+-]+$/;

/**
 * The startup-version stamp, when the footer can carry it. The stamp rides
 * an environment variable any wrapper can set; a value with a newline or a
 * `)` (both stop the strip regex early) would build a footer the strip
 * cannot remove on a second pass. Anything but the shape of a real package
 * version yields undefined so the caller falls back to its own version.
 *
 * 日本語
 * 起動時のバージョンスタンプ（フッターが運べる場合）。スタンプはどのラッパーでも設定できる環境変数に乗っている。改行や `)` を含む値（どちらも除去の正規表現を
 * 早く止める）は、2 回目の処理で除去できないフッターを作ってしまう。実際のパッケージバージョンの形以外は undefined を返し、呼び出し側は自分のバージョンに後退する。
 */
export function footerVersion(stamp: string | undefined): string | undefined {
  return stamp !== undefined && FOOTER_VERSION_RE.test(stamp)
    ? stamp
    : undefined;
}
